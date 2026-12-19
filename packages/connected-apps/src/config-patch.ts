import { ANTSEED_MODEL_MAX_OUTPUT_TOKENS } from '@antseed/protocol/service-api';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { Document, parseDocument } from 'yaml';
import {
  WSL_TOOL_PROBES,
  discoverWslToolTargets,
  readWslTargetsForTool,
  saveWslTargetsForTool,
  writeWslTargetsForTool,
  type WslConfigTarget,
  type WslTool,
} from './wsl.js';
import {
  CONNECTED_APP_DEFAULT_REASONING,
  CONNECTED_APP_REASONING_LEVELS,
  ROUTED_MODEL_ALIAS,
  backupConfigFile,
  expandTilde,
  forgetSelection,
  modelContextWindow,
  modelMaxOutputTokens,
  parseJsoncObject,
  pickModel,
  pickModels,
  readJsoncFile,
  readSelection,
  rememberSelection,
  sha256Hex,
  stripJsoncComments,
  stripJsoncTrailingCommas,
  tryReadConfigPatchFile,
  writeJsonFile,
  writtenModelCapabilities,
  writtenModelCapabilityFields,
  type ModelCapabilities,
  type ModelCapabilityField,
  writePrivateFile,
  type ConfigPatchModel,
  type JsonObject,
} from './config-patch-files.js';
import {
  GOOSE_CUSTOM_PROVIDER,
  applyGooseProviderToFile,
  isLoopbackHost,
  readGooseCustomProvider,
  readGoosePatchState,
  readYamlTopLevelString,
  removeGooseProviderFromFile,
} from './config-patch/goose.js';
import {
  applyCodexProviderToFile,
  finishCodexConfigPatch,
  isCodexProviderTableHeader,
  readTomlTopLevelString,
  removeCodexProviderFromFile,
} from './config-patch/codex.js';

export { ROUTED_MODEL_ALIAS, parseJsoncObject, stripJsoncComments, stripJsoncTrailingCommas };
export type { ConfigPatchModel };
export { writtenModelCapabilities, type ModelCapabilities, type ModelCapabilityField } from './config-patch-files.js';
export { activeCodexCatalogWindows, unescapeTomlBasicString } from './config-patch/codex.js';

const ROUTED_MODEL_ALIAS_LABEL = 'Antseed Auto';
// Droid requires the `custom:` namespace to resolve this through `customModels`;
// an unprefixed value is treated as a Factory-managed model and triggers Factory authentication.
const DROID_ROUTED_MODEL_ID = 'custom:Antseed-Auto-0';
/** Where Droid's effort picker starts for a reasoning model. */
const DROID_DEFAULT_REASONING = 'high';

/**
 * Config patches point a tool's own configuration at the buyer proxy. Each
 * supported tool has its own on-disk format:
 *  - `opencode` (default): JSONC `provider` map (OpenCode's opencode.jsonc)
 *  - `codex`: TOML `[model_providers.*]` table (Codex CLI's config.toml)
 *  - `droid`: JSON `customModels` array plus default model (Factory settings.json)
 *  - `pi`: JSON providers map plus a settings file (pi's models.json/settings.json)
 *  - `crush`: JSON `providers` map with an openai-compat entry (Crush's crush.json)
 *  - `goose`: flat env-style YAML keys (goose's config.yaml)
 *  - `hermes`: nested YAML provider + model selection (Hermes' config.yaml)
 *  - `zed`: JSONC settings with `language_models.openai_compatible` (Zed's settings.json)
 *  - `claude-code`: JSON `env` and `model` keys (Claude Code's user settings.json)
 */
export type OpencodeConfigPatchDef = {
  readonly format?: 'opencode';
  readonly configPath: string;
  readonly providerKey: string;
  readonly npm: string;
  readonly providerName: string;
  readonly baseURL: string;
  /** When set, the patcher targets actual installations of the named tool —
      native only if install signals exist, plus every WSL distro carrying it
      (Windows) — and throws when the tool is found nowhere, instead of
      blindly creating a config for a program that isn't there. Unset keeps
      the write-the-one-path behavior for generic/external profiles.
      See applyWithInstallProbe. */
  readonly installProbe?: 'opencode';
};

export type CodexConfigPatchDef = {
  readonly format: 'codex';
  readonly configPath: string;
  readonly providerKey: string;
  readonly providerName: string;
  readonly baseURL: string;
  readonly installProbe?: 'codex';
};

export type DroidConfigPatchDef = {
  readonly format: 'droid';
  /** Droid CLI and Factory Desktop's shared user settings. */
  readonly configPath: string;
  /** Custom model ID sent to the buyer proxy. */
  readonly providerKey: string;
  readonly providerName: string;
  readonly baseURL: string;
  readonly originator?: string;
  readonly installProbe?: 'droid';
};

export type PiConfigPatchDef = {
  readonly format: 'pi';
  /** pi models.json (custom providers). */
  readonly configPath: string;
  /** pi settings.json (default provider/model selection). */
  readonly settingsPath: string;
  readonly providerKey: string;
  readonly baseURL: string;
  readonly api: 'openai-completions' | 'openai-responses' | 'anthropic-messages';
  readonly originator?: string;
  readonly installProbe?: 'pi' | 'prime-agent';
};

export type CrushConfigPatchDef = {
  readonly format: 'crush';
  readonly configPath: string;
  /** POSIX config path for WSL installs — `configPath` is resolved to a
      Windows known folder at definition time, which is meaningless inside a
      distro. */
  readonly wslConfigPath?: string;
  readonly providerKey: string;
  readonly providerName: string;
  readonly baseURL: string;
  readonly installProbe?: 'crush';
};

export type GooseConfigPatchDef = {
  readonly format: 'goose';
  /** goose config.yaml (flat env-style keys). */
  readonly configPath: string;
  /** POSIX config path for WSL installs — see CrushConfigPatchDef. */
  readonly wslConfigPath?: string;
  /** goose provider engine ('openai' for openai-compatible hosts). */
  readonly providerKey: string;
  /** Host root without /v1 — goose appends the chat-completions path itself. */
  readonly baseURL: string;
  readonly installProbe?: 'goose';
};

export type HermesConfigPatchDef = {
  readonly format: 'hermes';
  /** Hermes user configuration (`~/.hermes/config.yaml`). */
  readonly configPath: string;
  /** Key under Hermes' named `providers` map. */
  readonly providerKey: string;
  readonly baseURL: string;
};

export type ZedConfigPatchDef = {
  readonly format: 'zed';
  readonly configPath: string;
  readonly providerKey: string;
  /** Key under language_models.openai_compatible; also the agent provider id. */
  readonly providerName: string;
  readonly baseURL: string;
};

export type ClaudeCodeConfigPatchDef = {
  readonly format: 'claude-code';
  readonly configPath: string;
  readonly providerKey: string;
  readonly baseURL: string;
  readonly installProbe?: 'claude';
};

export type T3CodeConfigPatchDef = {
  readonly format: 't3code';
  readonly configPath: string;
  readonly providerKey: string;
  readonly providerName: string;
  readonly baseURL: string;
};

/**
 * Claude Desktop ships a native third-party inference mode: when the profile
 * config says `deploymentMode: "3p"` it boots against a separate profile
 * directory (`Claude-3p`) whose applied entry in `configLibrary/` names an
 * Anthropic-Messages-compatible gateway to send all inference to. The patch
 * writes that profile pointing at the desktop's local Claude gateway (see
 * apps/desktop/src/main/connected-apps/claude-desktop-gateway.ts), which serves the model catalog
 * in Anthropic's native shape and forwards requests to the buyer proxy. The
 * 1p and 3p profiles are separate directories, so the user's normal Claude
 * login and state are untouched.
 */
export type ClaudeDesktopConfigPatchDef = {
  readonly format: 'claude-desktop';
  /** Claude's normal-profile claude_desktop_config.json (deploymentMode
      flip). posix only — Windows candidates come from
      claudeDesktopPatchTargets, which probes every known install layout. */
  readonly configPath: string;
  /** Claude's third-party profile root (the `Claude-3p` directory). */
  readonly thirdPartyDir: string;
  /** Gateway base URL carrying the `{claudeGatewayPort}` placeholder. */
  readonly baseURL: string;
};

export type ConfigPatchDef =
  | OpencodeConfigPatchDef
  | CodexConfigPatchDef
  | DroidConfigPatchDef
  | PiConfigPatchDef
  | CrushConfigPatchDef
  | GooseConfigPatchDef
  | HermesConfigPatchDef
  | ZedConfigPatchDef
  | ClaudeCodeConfigPatchDef
  | T3CodeConfigPatchDef
  | ClaudeDesktopConfigPatchDef;

/**
 * Loopback port of the desktop's Claude Desktop gateway. Lives here (not in
 * the desktop's claude-desktop-gateway.ts) so this electron-free module stays the single
 * import direction: the gateway imports from config-patch, never the reverse.
 */
export const CLAUDE_GATEWAY_DEFAULT_PORT = Number(process.env['ANTSEED_CLAUDE_GATEWAY_PORT']) || 8380;
/** Fixed id of the managed third-party profile entry in Claude's configLibrary. */
export const CLAUDE_DESKTOP_PROFILE_ID = '00000000-0000-4000-8000-0000a4753eed';
const CLAUDE_DESKTOP_PROFILE_NAME = 'Antseed';

export function readString(raw: Record<string, unknown>, key: string): string | undefined {
  const value = raw[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export function readRequiredString(raw: Record<string, unknown>, key: string, context: string | number): string {
  const value = readString(raw, key);
  if (!value) throw new Error(`System Proxy profile ${context} requires ${key}`);
  return value;
}

/** Parses a profile's configPatch blob into a ConfigPatchDef. Every format in
 *  the union needs its own branch here — an unmatched format falls through to
 *  opencode, whose `npm` requirement then throws at profile load (i.e. app
 *  startup). Lives in this electron-free module so tests can feed every
 *  default profile through it. */
export function readConfigPatch(value: unknown, profileName: string): ConfigPatchDef | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`configPatch for ${profileName} must be an object`);
  }
  const raw = value as Record<string, unknown>;
  const format = readString(raw, 'format');
  // Claude Desktop's gateway profile has no provider entry of its own —
  // auth is a placeholder key the loopback gateway ignores — so it skips
  // the providerKey every other format requires.
  if (format === 'claude-desktop') {
    return {
      format: 'claude-desktop',
      configPath: readRequiredString(raw, 'configPath', profileName),
      thirdPartyDir: readRequiredString(raw, 'thirdPartyDir', profileName),
      baseURL: readRequiredString(raw, 'baseURL', profileName),
    };
  }
  const configPath = readRequiredString(raw, 'configPath', profileName);
  const providerKey = readRequiredString(raw, 'providerKey', profileName);
  const baseURL = readRequiredString(raw, 'baseURL', profileName);
  if (format === 'codex') {
    return {
      format: 'codex',
      configPath,
      providerKey,
      providerName: readRequiredString(raw, 'providerName', profileName),
      baseURL,
      ...(raw['installProbe'] === 'codex' ? { installProbe: 'codex' as const } : {}),
    };
  }
  if (format === 'droid') {
    const originator = readString(raw, 'originator');
    return {
      format: 'droid',
      configPath,
      providerKey,
      providerName: readRequiredString(raw, 'providerName', profileName),
      baseURL,
      ...(originator ? { originator } : {}),
      ...(raw['installProbe'] === 'droid' ? { installProbe: 'droid' as const } : {}),
    };
  }
  if (format === 'pi') {
    const api = raw['api'];
    const originator = readString(raw, 'originator');
    const installProbe = raw['installProbe'];
    return {
      format: 'pi',
      configPath,
      settingsPath: readRequiredString(raw, 'settingsPath', profileName),
      providerKey,
      baseURL,
      api: api === 'openai-responses' || api === 'anthropic-messages' ? api : 'openai-completions',
      ...(originator ? { originator } : {}),
      ...(installProbe === 'pi' || installProbe === 'prime-agent' ? { installProbe } : {}),
    };
  }
  if (format === 'crush') {
    const wslConfigPath = readString(raw, 'wslConfigPath');
    return {
      format: 'crush',
      configPath,
      ...(wslConfigPath ? { wslConfigPath } : {}),
      providerKey,
      providerName: readRequiredString(raw, 'providerName', profileName),
      baseURL,
      ...(raw['installProbe'] === 'crush' ? { installProbe: 'crush' as const } : {}),
    };
  }
  if (format === 'goose') {
    const wslConfigPath = readString(raw, 'wslConfigPath');
    return {
      format: 'goose',
      configPath,
      ...(wslConfigPath ? { wslConfigPath } : {}),
      providerKey,
      baseURL,
      ...(raw['installProbe'] === 'goose' ? { installProbe: 'goose' as const } : {}),
    };
  }
  if (format === 'hermes') {
    return {
      format: 'hermes',
      configPath,
      providerKey,
      baseURL,
    };
  }
  if (format === 'zed') {
    return {
      format: 'zed',
      configPath,
      providerKey,
      providerName: readRequiredString(raw, 'providerName', profileName),
      baseURL,
    };
  }
  if (format === 'claude-code') {
    return {
      format: 'claude-code',
      configPath,
      providerKey,
      baseURL,
      ...(raw['installProbe'] === 'claude' ? { installProbe: 'claude' as const } : {}),
    };
  }
  if (format === 't3code') {
    return {
      format: 't3code',
      configPath,
      providerKey,
      providerName: readRequiredString(raw, 'providerName', profileName),
      baseURL,
    };
  }
  return {
    format: 'opencode',
    configPath,
    providerKey,
    npm: readRequiredString(raw, 'npm', profileName),
    providerName: readRequiredString(raw, 'providerName', profileName),
    baseURL,
    ...(raw['installProbe'] === 'opencode' ? { installProbe: 'opencode' as const } : {}),
  };
}

/**
 * Where a patched tool should send its requests: an Antseed gateway (local
 * `antseed gateway` or a remote https one) that authenticates with a real API
 * key and serves plain model ids. Passing a bare port to writeConfigPatch
 * instead keeps the legacy buyer-proxy behavior (keyless loopback proxy, the
 * single ROUTED_MODEL_ALIAS model).
 */
export type ConfigPatchTarget = {
  /** Gateway origin without /v1 and without trailing slash, e.g. http://localhost:8379 or https://gw.example.com */
  origin: string;
  /**
   * Sent as the tool's API key / bearer token, written into its config
   * wherever the tool reads one from there. Zed doesn't: it keeps keys only
   * in its own keychain, so for Zed the caller has the user paste this key
   * (the desktop's apps view shows Zed as "Paste key in Zed", with the key to
   * copy, until the user confirms it is in).
   */
  apiKey: string;
  /**
   * Text models the gateway serves; tools that need a static model list get
   * all of them. Tools that take effort levels in their config get them for
   * the models marked `reasoning`.
   */
  models: ReadonlyArray<ConfigPatchModel>;
  /**
   * Text models the gateway also serves but `models` leaves out (only
   * low-trust sellers serve them, say). A tool already on one of them keeps
   * it, listed beside `models`; the rest stay out of the tool.
   */
  unlistedModels?: ReadonlyArray<ConfigPatchModel>;
  /**
   * Whether `models` is the gateway's list. False when it could not be read:
   * tools keep the list written last time. Without it, an empty `models`
   * counts as unread; a gateway that serves no text models passes true, and
   * tools get an empty list.
   */
  modelsLoaded?: boolean;
  /** Model to select when the tool has none (or still has a stale managed one). Defaults to models[0]. */
  defaultModel?: string;
};

/**
 * The models a write put in a tool's config: the ids it lists (the target's
 * models plus any unlisted one the tool is on) and the default it selected
 * where the tool had no selection it could keep. A selection the tool already
 * had is left out: rewriting it changes nothing for a running tool.
 */
export type WrittenModels = {
  readonly modelIds: readonly string[];
  readonly defaulted: readonly string[];
  /**
   * The window, reply limit and image input the config states for each listed
   * model, defaults applied: only the fields the app's config has. An app that
   * keeps none of them (T3 Code, Claude Code) gets none, so a change to one
   * changes nothing for it. Codex's come with its catalog (finishConfigPatchWithCapabilities).
   */
  readonly capabilities?: Readonly<Record<string, Partial<ModelCapabilities>>>;
};

/**
 * The capability fields each format writes per listed model, so
 * `WrittenModels.capabilities` states what the config states (the writers'
 * tests check the two agree). Codex's window is in its catalog, which lands
 * after the write: `finishConfigPatchWithCapabilities` reports it.
 */
const WRITTEN_CAPABILITY_FIELDS: Partial<Record<NonNullable<ConfigPatchDef['format']>, readonly ModelCapabilityField[]>> = {
  opencode: ['contextWindow', 'maxOutputTokens', 'images'],
  droid: ['maxOutputTokens'],
  pi: ['contextWindow', 'maxOutputTokens'],
  crush: ['contextWindow', 'maxOutputTokens'],
  goose: ['contextWindow'],
  hermes: ['contextWindow'],
  zed: ['contextWindow'],
};

/** The capabilities the config states for `modelIds`, given the fields its format writes. */
function writtenCapabilities(t: ResolvedTarget, modelIds: readonly string[], fields: readonly ModelCapabilityField[]): Record<string, Partial<ModelCapabilities>> {
  if (fields.length === 0) return {};
  // A listed model wins over an unlisted one of the same id, as in the writers.
  const byId = new Map([...t.unlistedModels, ...t.models].map((model) => [model.id, model]));
  return Object.fromEntries(modelIds.flatMap((id) => {
    const model = byId.get(id);
    return model ? [[id, writtenModelCapabilityFields(model, fields)]] : [];
  }));
}

/** A ConfigPatchTarget (or legacy buyer port) normalized for the writers. */
export type ResolvedTarget = {
  /** True for the numeric buyer-port form: writers keep their pre-gateway output byte for byte. */
  readonly legacy: boolean;
  readonly apiKey: string;
  readonly models: ReadonlyArray<ConfigPatchModel>;
  readonly modelIds: readonly string[];
  /** Served but not listed; see ConfigPatchTarget. `pickModels` adds the one a tool is on. */
  readonly unlistedModels: ReadonlyArray<ConfigPatchModel>;
  /** False when the model list could not be read: writers keep the one they wrote last. */
  readonly modelsLoaded: boolean;
  readonly defaultModel?: string;
  /** Whether WSL configs get the distro-reachable host substituted in. */
  readonly loopback: boolean;
  /** Told what each `pickModels` call chose, so `writeConfigPatch` can report it. */
  readonly recordPick?: (pick: { modelIds: readonly string[]; defaulted: readonly string[] }) => void;
  /** Resolves a profile baseURL template (`http://localhost:{buyerPort}[/v1]`). */
  baseUrl(template: string): string;
};

function isLoopbackOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return host === 'localhost' || /^127\./.test(host) || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

function resolveTarget(target: ConfigPatchTarget | number): ResolvedTarget {
  if (typeof target === 'number') {
    return {
      legacy: true,
      apiKey: 'antseed',
      models: [{ id: ROUTED_MODEL_ALIAS, label: ROUTED_MODEL_ALIAS_LABEL }],
      modelIds: [ROUTED_MODEL_ALIAS],
      unlistedModels: [],
      modelsLoaded: true,
      defaultModel: ROUTED_MODEL_ALIAS,
      loopback: true,
      baseUrl: (template) => template.replace('{buyerPort}', String(target)),
    };
  }
  const origin = target.origin.trim().replace(/\/+$/, '');
  return {
    legacy: false,
    apiKey: target.apiKey,
    models: target.models,
    modelIds: target.models.map((model) => model.id),
    unlistedModels: target.unlistedModels ?? [],
    modelsLoaded: target.modelsLoaded ?? target.models.length > 0,
    ...(target.defaultModel ? { defaultModel: target.defaultModel } : {}),
    loopback: isLoopbackOrigin(origin),
    // Profile templates are `<scheme>://<host>:{buyerPort}` plus an optional
    // path (`/v1`); the gateway origin replaces the scheme/host/port part.
    baseUrl: (template) => template.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*\{buyerPort\}/i, origin),
  };
}

function modelLabel(model: { id: string; label?: string }): string {
  return model.label ?? model.id;
}

function isBuyerProxyRoutablePeerId(peerId: string): boolean {
  const normalized = peerId.trim().toLowerCase().replace(/^0x/, '');
  return /^[0-9a-f]{40}$/.test(normalized);
}

function readConfigPatchFile(filePath: string): JsonObject {
  if (!existsSync(filePath)) {
    return {};
  }
  return readJsoncFile(filePath) ?? {};
}

function pickKeys(source: JsonObject, keys: readonly string[]): JsonObject {
  return Object.fromEntries(keys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]));
}

function removeFromStringArray(config: JsonObject, key: string, value: string): void {
  const arr = config[key];
  if (!Array.isArray(arr)) return;
  const filtered = arr.filter((item) => item !== value);
  if (filtered.length === 0) delete config[key];
  else config[key] = filtered;
}

/**
 * Validates the peer ID, then delegates to `writeConfigPatch`.
 *
 * See `writeConfigPatch` for gateway-target and legacy buyer-port behavior.
 */
export function applyConfigPatch(patch: ConfigPatchDef, peerId: string, target: ConfigPatchTarget | number, wslTargetsFile?: string): void {
  if (!isBuyerProxyRoutablePeerId(peerId)) {
    throw new Error('Config-based routing requires a 40-character hex peer ID. Select a chain-backed peer before enabling this tool.');
  }
  writeConfigPatch(patch, target, wslTargetsFile);
}

/**
 * Write a tool's config so it talks to `target`.
 *
 * - A ConfigPatchTarget points the tool at an Antseed gateway: the gateway
 *   origin replaces the profile's `http://localhost:{buyerPort}` base, the
 *   real API key is written wherever the tool takes one, and the gateway's
 *   models become the tool's model list. A model the user already selected
 *   in the tool is kept while the gateway still serves it.
 * - A number is the legacy buyer-proxy port: loopback base URL, the dummy
 *   'antseed' key, and the single ROUTED_MODEL_ALIAS model (the CLI's
 *   `antseed apps connect`).
 *
 * Returns the models the tool's config was written with (see WrittenModels).
 */
export function writeConfigPatch(patch: ConfigPatchDef, target: ConfigPatchTarget | number, wslTargetsFile?: string): WrittenModels {
  const { modelIds, defaulted } = writeConfigPatchWithCapabilities(patch, target, wslTargetsFile);
  return { modelIds, defaulted };
}

/** Like writeConfigPatch, also reporting the limits and input types the tool was given. */
export function writeConfigPatchWithCapabilities(
  patch: ConfigPatchDef,
  target: ConfigPatchTarget | number,
  wslTargetsFile?: string,
): Required<WrittenModels> {
  const modelIds = new Set<string>();
  const defaulted = new Set<string>();
  let picked = false;
  const t: ResolvedTarget = {
    ...resolveTarget(target),
    recordPick: (pick) => {
      picked = true;
      for (const id of pick.modelIds) modelIds.add(id);
      for (const id of pick.defaulted) defaulted.add(id);
    },
  };
  writeConfigPatchFor(patch, t, wslTargetsFile);
  // A writer that doesn't pick (it lists the target's models and selects none) writes the target's list.
  const written = [...(picked ? modelIds : t.modelIds)].sort();
  return {
    modelIds: written,
    defaulted: [...defaulted].sort(),
    // The numeric buyer port writes its fixed alias with the defaults, whatever is announced.
    capabilities: t.legacy ? {} : writtenCapabilities(t, written, WRITTEN_CAPABILITY_FIELDS[patch.format ?? 'opencode'] ?? []),
  };
}

function writeConfigPatchFor(patch: ConfigPatchDef, t: ResolvedTarget, wslTargetsFile?: string): void {
  if (patch.format === 'codex') {
    applyCodexConfigPatch(patch, t, wslTargetsFile);
    return;
  }
  if (patch.format === 'droid') {
    applyDroidConfigPatch(patch, t, wslTargetsFile);
    return;
  }
  if (patch.format === 'pi') {
    applyPiConfigPatch(patch, t, wslTargetsFile);
    return;
  }
  if (patch.format === 'crush') {
    applyCrushConfigPatch(patch, t, wslTargetsFile);
    return;
  }
  if (patch.format === 'goose') {
    applyGooseConfigPatch(patch, t, wslTargetsFile);
    return;
  }
  if (patch.format === 'hermes') {
    applyHermesConfigPatch(patch, t);
    return;
  }
  if (patch.format === 'zed') {
    applyZedConfigPatch(patch, t);
    return;
  }
  if (patch.format === 'claude-code') {
    applyClaudeCodeConfigPatch(patch, t, wslTargetsFile);
    return;
  }
  if (patch.format === 't3code') {
    applyT3CodeConfigPatch(patch, t);
    return;
  }
  if (patch.format === 'claude-desktop') {
    applyClaudeDesktopConfigPatch(patch, t);
    return;
  }
  applyOpencodeConfigPatch(patch, t, wslTargetsFile);
}

/** Replace the host of a base URL, leaving scheme, port, and path untouched.
    Regex rather than URL because the string may still carry the `{buyerPort}`
    placeholder, which URL refuses to parse. */
export function substituteBaseUrlHost(baseURL: string, host: string): string {
  return baseURL.replace(/^(https?:\/\/)(?:\[[^\]]*\]|[^/:]+)/, `$1${host}`);
}

function wslBaseUrl(baseURL: string, wslHost: string, loopback: boolean): string {
  return loopback ? substituteBaseUrlHost(baseURL, wslHost) : baseURL;
}

/**
 * The base URL a patch writes for `target` from a profile template. With
 * `wslHost`, the URL a WSL distro gets: a loopback origin is rewritten to the
 * host the distro reaches Windows on; a remote origin is used as-is.
 */
export function configPatchBaseUrl(template: string, target: ConfigPatchTarget | number, wslHost?: string): string {
  const t = resolveTarget(target);
  const url = t.baseUrl(template);
  return wslHost ? wslBaseUrl(url, wslHost, t.loopback) : url;
}

/** Signals that a tool actually exists natively: its config dir, its
    home-relative install/state locations (shared with the WSL probe), or the
    binary on PATH. Any one suffices — a GUI process sees a reduced PATH, and
    some tools only create the config dir once configured. */
function nativeToolInstalled(tool: WslTool, configFilePath: string): boolean {
  if (existsSync(path.dirname(configFilePath))) return true;
  const probe = WSL_TOOL_PROBES[tool];
  if (probe.signals.some((signal) => existsSync(path.join(homedir(), ...signal.split('/'))))) return true;
  try {
    if (process.platform === 'win32') {
      execFileSync('where.exe', [probe.binary], { stdio: 'ignore', windowsHide: true });
    } else {
      execFileSync('/bin/sh', ['-c', `command -v ${probe.binary}`], { stdio: 'ignore' });
    }
    return true;
  } catch {
    return false;
  }
}

type PatchFilePaths = { configPath: string; settingsPath?: string };

/**
 * One tool's patch: straight to its native config when the patch doesn't probe
 * for installs, otherwise wherever the tool is installed (natively and in WSL).
 */
function applyToolPatch(opts: {
  tool: WslTool;
  /** The patch's `installProbe`; probing applies only when it names this tool. */
  probe: string | undefined;
  /** The patch's base URL template. */
  template: string;
  native: PatchFilePaths;
  posix: PatchFilePaths;
  t: ResolvedTarget;
  wslTargetsFile?: string;
  write: (paths: PatchFilePaths, baseURL: string) => void;
}): void {
  const baseURL = opts.t.baseUrl(opts.template);
  if (opts.probe !== opts.tool) {
    opts.write(opts.native, baseURL);
    return;
  }
  applyWithInstallProbe({
    tool: opts.tool,
    native: opts.native,
    posix: opts.posix,
    baseURL,
    rewriteWslHost: opts.t.loopback,
    wslTargetsFile: opts.wslTargetsFile,
    write: opts.write,
  });
}

/**
 * Shared install-probe patching: write the config to the native install only
 * when install signals exist, write it into every WSL distro carrying the
 * tool (with a base URL host that distro can reach), remember the WSL
 * targets for removal, and throw when the tool is found nowhere.
 */
function applyWithInstallProbe(opts: {
  tool: WslTool;
  native: PatchFilePaths;
  /** `~/`-rooted config locations, for mapping into WSL distros. */
  posix: PatchFilePaths;
  baseURL: string;
  /** False for a remote (non-loopback) gateway origin: WSL configs get the URL as-is. */
  rewriteWslHost: boolean;
  wslTargetsFile?: string;
  write: (paths: PatchFilePaths, baseURL: string) => void;
}): void {
  const nativeInstalled = nativeToolInstalled(opts.tool, opts.native.configPath);
  const wslTargets = discoverWslToolTargets(opts.tool, opts.posix);
  if (!nativeInstalled && wslTargets.length === 0) {
    throw new Error(
      `${opts.tool} was not found on this machine`
      + (process.platform === 'win32' ? ' or in any WSL distro' : '')
      + ` — nothing to connect. Looked for ${path.dirname(opts.native.configPath)}, `
      + `its home install locations, and a ${WSL_TOOL_PROBES[opts.tool].binary} binary on PATH. `
      + `Install ${opts.tool} (or run it once), then reconnect.`,
    );
  }
  if (nativeInstalled) opts.write(opts.native, opts.baseURL);
  const wslTargetsFile = opts.wslTargetsFile;
  writeWslTargets(wslTargets, {
    remembered: wslTargetsFile ? readWslTargetsForTool(wslTargetsFile, opts.tool) : [],
    // Must be on disk before any WSL config gets the key: disconnect only visits remembered paths.
    save: (rows) => { if (wslTargetsFile) writeWslTargetsForTool(wslTargetsFile, opts.tool, rows); },
    // Inside WSL, `localhost` is the distro's own VM under NAT networking —
    // a loopback config must carry the host the distro can actually reach the
    // Windows-side proxy/gateway on. A remote origin is reachable as-is.
    write: (target) => opts.write(
      { configPath: target.configPath, ...(target.settingsPath ? { settingsPath: target.settingsPath } : {}) },
      wslBaseUrl(opts.baseURL, target.host, opts.rewriteWslHost),
    ),
  });
}

/**
 * Patches each WSL target, remembering them all before writing any: a write
 * that fails partway leaves the ones already written (holding the gateway URL
 * and key) where disconnect can find them, and a save that fails writes
 * nothing. A remembered config this discovery didn't find again (a distro that
 * didn't answer, or one whose home moved) keeps its row too, since that file
 * may still hold them.
 */
export function writeWslTargets(
  targets: readonly WslConfigTarget[],
  opts: { remembered: readonly WslConfigTarget[]; save: (rows: WslConfigTarget[]) => void; write: (target: WslConfigTarget) => void },
): void {
  const rediscovered = new Set(targets.map(wslTargetFilesKey));
  opts.save([...opts.remembered.filter((target) => !rediscovered.has(wslTargetFilesKey(target))), ...targets]);
  for (const target of targets) opts.write(target);
}

/** The files a target patches, compared as Windows does: case-insensitive, either WSL share root. */
function wslTargetFilesKey(target: WslConfigTarget): string {
  const normalize = (filePath: string | undefined): string =>
    (filePath ?? '').replace(/\//g, '\\').replace(/^\\\\wsl\$\\/i, '\\\\wsl.localhost\\').toLowerCase();
  return `${target.distro.toLowerCase()}\u0000${normalize(target.configPath)}\u0000${normalize(target.settingsPath)}`;
}

/** The distro's share (`\\\\wsl$\\Ubuntu\\`), or the config's folder for any other path. */
export function wslShareRoot(configPath: string): string {
  const share = /^(\\\\[^\\]+\\[^\\]+)(\\|$)/.exec(configPath);
  return share ? `${share[1]}\\` : path.dirname(configPath);
}

/**
 * Unpatch the WSL targets remembered for `tool` and forget them. One that can't
 * be reached (a stopped distro, an unavailable share) is kept and reported: its
 * config may hold a live gateway URL and key, so it still needs cleaning up.
 */
function removeWslInstalls(
  tool: WslTool,
  wslTargetsFile: string | undefined,
  removeFrom: (target: WslConfigTarget) => boolean,
): boolean {
  if (!wslTargetsFile) return false;
  let changed = false;
  const failed: WslConfigTarget[] = [];
  for (const target of readWslTargetsForTool(wslTargetsFile, tool)) {
    // An unavailable share looks like a missing file, which the removers take as
    // nothing to remove. Only a share that answers counts as cleaned up.
    if (!existsSync(wslShareRoot(target.configPath))) {
      failed.push(target);
      continue;
    }
    try {
      if (removeFrom(target)) changed = true;
    } catch {
      failed.push(target);
    }
  }
  saveWslTargetsForTool(wslTargetsFile, tool, failed);
  if (failed.length > 0) {
    throw new Error(`Could not reach WSL (${failed.map((target) => target.distro).join(', ')}) to remove Antseed from ${tool}. Start it and try again.`);
  }
  return changed;
}

function applyOpencodeConfigPatch(patch: OpencodeConfigPatchDef, t: ResolvedTarget, wslTargetsFile?: string): void {
  applyToolPatch({
    tool: 'opencode',
    probe: patch.installProbe,
    template: patch.baseURL,
    native: { configPath: expandTilde(patch.configPath) },
    posix: { configPath: patch.configPath },
    t,
    wslTargetsFile,
    write: (paths, url) => applyOpencodeProviderToFile(paths.configPath, patch, url, t),
  });
}

function applyOpencodeProviderToFile(filePath: string, patch: OpencodeConfigPatchDef, baseURL: string, t: ResolvedTarget): void {
  backupConfigFile(filePath);
  const config = readConfigPatchFile(filePath);

  const providers = (config['provider'] && typeof config['provider'] === 'object' && !Array.isArray(config['provider']))
    ? config['provider'] as JsonObject
    : {};
  const prefix = `${patch.providerKey}/`;
  const current = typeof config['model'] === 'string' && config['model'].startsWith(prefix)
    ? config['model'].slice(prefix.length)
    : undefined;
  const pick = pickModel(t, current);
  providers[patch.providerKey] = {
    name: patch.providerName,
    npm: patch.npm,
    options: {
      baseURL,
      apiKey: t.apiKey,
    },
    models: t.modelsLoaded
      ? Object.fromEntries(pick.models.map((model) => {
        // OpenCode reads image input from both fields: one value keeps them in step.
        const { contextWindow, maxOutputTokens, images: attachment } = writtenModelCapabilities(model);
        return [model.id, {
          name: modelLabel(model),
          attachment,
          modalities: { input: attachment ? ['text', 'image'] : ['text'], output: ['text'] },
          ...(model.reasoning ? { reasoning: true } : {}),
          limit: { context: contextWindow, output: maxOutputTokens },
        }];
      }))
      : asObject(asObject(providers[patch.providerKey])['models']),
  };
  config['provider'] = providers;
  const selected = pick.selected;
  if (selected) {
    if (current === undefined) rememberSelection(filePath, pickKeys(config, ['model']));
    config['model'] = `${prefix}${selected}`;
  }
  removeFromStringArray(config, 'disabled_providers', patch.providerKey);

  writeJsonFile(filePath, config);
}

export function removeConfigPatch(patch: ConfigPatchDef, wslTargetsFile?: string): boolean {
  if (patch.format === 'codex') {
    return removeCodexConfigPatch(patch, wslTargetsFile);
  }
  if (patch.format === 'droid') {
    return removeDroidConfigPatch(patch, wslTargetsFile);
  }
  if (patch.format === 'pi') {
    return removePiConfigPatch(patch, wslTargetsFile);
  }
  if (patch.format === 'crush') {
    return removeCrushConfigPatch(patch, wslTargetsFile);
  }
  if (patch.format === 'goose') {
    return removeGooseConfigPatch(patch, wslTargetsFile);
  }
  if (patch.format === 'hermes') {
    return removeHermesConfigPatch(patch);
  }
  if (patch.format === 'zed') {
    return removeZedConfigPatch(patch);
  }
  if (patch.format === 'claude-code') {
    return removeClaudeCodeConfigPatch(patch, wslTargetsFile);
  }
  if (patch.format === 't3code') {
    return removeT3CodeConfigPatch(patch);
  }
  if (patch.format === 'claude-desktop') {
    return removeClaudeDesktopConfigPatch(patch);
  }
  let changed = removeOpencodeProviderFromFile(expandTilde(patch.configPath), patch);
  if (patch.installProbe === 'opencode') {
    changed = removeWslInstalls('opencode', wslTargetsFile, (target) => removeOpencodeProviderFromFile(target.configPath, patch)) || changed;
  }
  return changed;
}

function removeOpencodeProviderFromFile(filePath: string, patch: OpencodeConfigPatchDef): boolean {
  const config = tryReadConfigPatchFile(filePath);
  if (!config) return false;
  backupConfigFile(filePath);

  let changed = false;
  const providers = config['provider'];
  if (providers && typeof providers === 'object' && !Array.isArray(providers) && (patch.providerKey in (providers as JsonObject))) {
    delete (providers as JsonObject)[patch.providerKey];
    changed = true;
  }
  const saved = readSelection(filePath);
  if (typeof config['model'] === 'string' && config['model'].startsWith(`${patch.providerKey}/`)) {
    delete config['model'];
    Object.assign(config, pickKeys(saved, ['model']));
    changed = true;
  }
  if (changed) writeJsonFile(filePath, config);
  forgetSelection(filePath);
  return changed;
}

type DroidPatchState = {
  readonly version: 1 | 2;
  readonly configExisted: boolean;
  readonly customModelsPresent: boolean;
  readonly modelPresent: boolean;
  readonly modelValue?: unknown;
  readonly sessionDefaultSettingsPresent: boolean;
  readonly sessionDefaultModelPresent: boolean;
  readonly sessionDefaultModelValue?: unknown;
  /** `id`s of the gateway customModels entries Antseed wrote last. Empty for
      the legacy single-alias entry, which is recognized by its `model`. */
  readonly managedModelIds: readonly string[];
};

function droidPatchStatePath(filePath: string): string {
  return `${filePath}.antseed.state.json`;
}

function readDroidPatchState(filePath: string): DroidPatchState | null {
  const state = tryReadConfigPatchFile(droidPatchStatePath(filePath));
  if (!state) return null;
  if ((state['version'] !== 1 && state['version'] !== 2)
    || typeof state['configExisted'] !== 'boolean'
    || typeof state['customModelsPresent'] !== 'boolean'
    || typeof state['modelPresent'] !== 'boolean'
    || (state['version'] === 2 && (
      typeof state['sessionDefaultSettingsPresent'] !== 'boolean'
      || typeof state['sessionDefaultModelPresent'] !== 'boolean'
    ))) {
    throw new Error(`Invalid Antseed Droid restore state at ${droidPatchStatePath(filePath)}`);
  }
  return {
    version: state['version'],
    configExisted: state['configExisted'],
    customModelsPresent: state['customModelsPresent'],
    modelPresent: state['modelPresent'],
    ...(state['modelPresent'] ? { modelValue: state['modelValue'] } : {}),
    sessionDefaultSettingsPresent: state['version'] === 2 && state['sessionDefaultSettingsPresent'] === true,
    sessionDefaultModelPresent: state['version'] === 2 && state['sessionDefaultModelPresent'] === true,
    ...(state['version'] === 2 && state['sessionDefaultModelPresent']
      ? { sessionDefaultModelValue: state['sessionDefaultModelValue'] }
      : {}),
    managedModelIds: Array.isArray(state['managedModelIds'])
      ? state['managedModelIds'].filter((id): id is string => typeof id === 'string')
      : [],
  };
}

function writeDroidPatchState(filePath: string, state: DroidPatchState): void {
  writeJsonFile(droidPatchStatePath(filePath), {
    version: 2,
    configExisted: state.configExisted,
    customModelsPresent: state.customModelsPresent,
    modelPresent: state.modelPresent,
    ...(state.modelPresent ? { modelValue: state.modelValue } : {}),
    sessionDefaultSettingsPresent: state.sessionDefaultSettingsPresent,
    sessionDefaultModelPresent: state.sessionDefaultModelPresent,
    ...(state.sessionDefaultModelPresent ? { sessionDefaultModelValue: state.sessionDefaultModelValue } : {}),
    ...(state.managedModelIds.length > 0 ? { managedModelIds: [...state.managedModelIds] } : {}),
  });
}

function deleteDroidPatchState(filePath: string): void {
  try {
    unlinkSync(droidPatchStatePath(filePath));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

function droidCustomModels(config: JsonObject, filePath: string): unknown[] {
  const customModels = config['customModels'];
  if (customModels === undefined) return [];
  if (!Array.isArray(customModels)) {
    throw new Error(`Droid customModels at ${filePath} must be an array`);
  }
  return customModels;
}

function isDroidModel(value: unknown, model: string): boolean {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && (value as JsonObject)['model'] === model);
}

function droidEntryId(value: unknown): unknown {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject)['id'] : undefined;
}

/** A customModels entry Antseed wrote: the legacy alias entry (by `model`)
    or a gateway entry whose `id` the sidecar recorded. */
function isManagedDroidModel(value: unknown, patch: DroidConfigPatchDef, managedIds: ReadonlySet<string>): boolean {
  if (isDroidModel(value, patch.providerKey)) return true;
  const id = droidEntryId(value);
  return typeof id === 'string' && managedIds.has(id);
}

/** Every customModels entry Antseed writes has an id under this prefix. */
const DROID_MANAGED_ID_PREFIX = 'custom:Antseed-';

function hasDroidManagedId(id: unknown): id is string {
  return typeof id === 'string' && id.startsWith(DROID_MANAGED_ID_PREFIX);
}

/**
 * Without the restore state, an entry an earlier connect left behind. The id
 * prefix alone is not enough: Droid derives ids from the display name, so a
 * user's own "Antseed …" model gets the same prefix. Every entry Antseed
 * writes also carries the patch's originator header, which a hand-made entry
 * doesn't; a patch without one falls back to the base URL being written.
 */
function isDroidLeftover(value: unknown, patch: DroidConfigPatchDef, baseURL: string): boolean {
  if (!hasDroidManagedId(droidEntryId(value))) return false;
  const entry = value as JsonObject;
  if (patch.originator) return asObject(entry['extraHeaders'])['originator'] === patch.originator;
  return entry['baseUrl'] === baseURL;
}

/** Droid's `custom:` namespace resolves ids through customModels; the index
    suffix mirrors the ids Droid generates itself. */
function droidGatewayModelId(model: { id: string; label?: string }, index: number): string {
  const slug = modelLabel(model).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'model';
  return `${DROID_MANAGED_ID_PREFIX}${slug}-${index}`;
}

function droidSessionDefaultSettings(config: JsonObject, filePath: string): JsonObject | undefined {
  const settings = config['sessionDefaultSettings'];
  if (settings === undefined) return undefined;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error(`Droid sessionDefaultSettings at ${filePath} must be an object`);
  }
  return settings as JsonObject;
}

function applyDroidConfigPatch(patch: DroidConfigPatchDef, t: ResolvedTarget, wslTargetsFile?: string): void {
  applyToolPatch({
    tool: 'droid',
    probe: patch.installProbe,
    template: patch.baseURL,
    native: { configPath: expandTilde(patch.configPath) },
    posix: { configPath: patch.configPath },
    t,
    wslTargetsFile,
    write: (paths, url) => applyDroidModelToFile(paths.configPath, patch, url, t),
  });
}

type DroidModelEntry = JsonObject & { id: string; model: string };

function applyDroidModelToFile(filePath: string, patch: DroidConfigPatchDef, baseURL: string, t: ResolvedTarget): void {
  const configExisted = existsSync(filePath);
  backupConfigFile(filePath);
  const config = readConfigPatchFile(filePath);
  const customModelsPresent = Object.prototype.hasOwnProperty.call(config, 'customModels');
  const customModels = droidCustomModels(config, filePath);
  const existingSessionDefaultSettings = droidSessionDefaultSettings(config, filePath);
  const state = readDroidPatchState(filePath);

  const extraHeaders = patch.originator ? { originator: patch.originator } : {};
  const headerFields = Object.keys(extraHeaders).length > 0 ? { extraHeaders } : {};
  const commonFields = {
    baseUrl: baseURL,
    provider: 'generic-chat-completion-api',
  };
  // With the restore state gone (deleted, say), entries an earlier connect
  // left are taken over instead of refusing to connect, and dropped like
  // entries the state recorded. Others under our id prefix are the user's.
  const leftovers = new Set(state ? [] : customModels.filter((model) => isDroidLeftover(model, patch, baseURL)));
  const managedIds = state?.managedModelIds ?? [...leftovers].map(droidEntryId).filter(hasDroidManagedId);
  const managedIdSet = new Set(managedIds);
  // Matched per entry without the state: a user's model may share an id with
  // a leftover.
  const ours = (model: unknown): boolean => (state ? isManagedDroidModel(model, patch, managedIdSet) : leftovers.has(model));

  // The selection is an entry id; map it back to the model it named so a
  // model the user picked in Droid survives the rewrite.
  const currentId = existingSessionDefaultSettings?.['model'];
  const recognizedIdSet = new Set([...managedIds, ...t.models.map(droidGatewayModelId)]);
  const previousEntry = customModels.find((model) => droidEntryId(model) === currentId
    && (state ? isManagedDroidModel(model, patch, recognizedIdSet) : ours(model)));
  const previousModel = previousEntry ? (previousEntry as JsonObject)['model'] : undefined;
  const pick = pickModel(t, previousModel);

  const entries: DroidModelEntry[] = t.legacy
    ? [{
      model: patch.providerKey,
      id: DROID_ROUTED_MODEL_ID,
      displayName: patch.providerName,
      ...commonFields,
      maxOutputTokens: ANTSEED_MODEL_MAX_OUTPUT_TOKENS,
      ...headerFields,
    }]
    : pick.models.map((model, index) => ({
      model: model.id,
      id: droidGatewayModelId(model, index),
      displayName: modelLabel(model),
      ...commonFields,
      maxOutputTokens: modelMaxOutputTokens(model),
      ...headerFields,
      // Droid has no per-model list of levels: it offers off/low/medium/high
      // for a model that names a default effort, starting at that one.
      ...(model.reasoning ? { reasoningEffort: DROID_DEFAULT_REASONING } : {}),
      apiKey: t.apiKey,
    }));
  const newIds = entries.map((entry) => entry.id);
  // Membership is checked per model; a gateway can list hundreds.
  const newIdSet = new Set(newIds);

  // Never replace a model the user defined: on a first connect that includes
  // one named like Antseed's alias without our marks; on any connect, an entry
  // we didn't write whose id a new gateway model would take. Disconnect
  // couldn't give such an entry back.
  const conflict = customModels.find((model) => {
    if (ours(model)) return false;
    const id = droidEntryId(model);
    return (!state && isDroidModel(model, patch.providerKey)) || (typeof id === 'string' && newIdSet.has(id));
  });
  if (conflict) {
    throw new Error(
      `Droid already defines a custom model named ${String((conflict as JsonObject)['model'] ?? droidEntryId(conflict))} in ${filePath}; refusing to overwrite it.`,
    );
  }
  // Model discovery failed for now: the selection still names our entries, so
  // keep them rather than lose the way back to the user's own default. They
  // still move to the current gateway and key.
  if (state && !t.legacy && !t.modelsLoaded) {
    config['customModels'] = customModels.map((model) => (isManagedDroidModel(model, patch, managedIdSet)
      ? { ...(model as JsonObject), baseUrl: baseURL, apiKey: t.apiKey, ...headerFields }
      : model));
    writeJsonFile(filePath, config);
    return;
  }
  const managedModelIds = t.legacy ? [] : newIds;
  // Old and new ids together until the config is written: a failed write
  // leaves the old entries in place (leftovers too, on a first connect
  // without the state), and disconnect has to recognize them.
  const pendingModelIds = [...new Set([...managedIds, ...managedModelIds])];
  // Whether the customModels list was the user's before Antseed wrote to it:
  // a list holding only leftovers was ours, an empty one is the user's.
  const userCustomModelsPresent = state
    ? state.customModelsPresent
    : customModelsPresent && (customModels.length === 0 || customModels.some((model) => !ours(model)));
  let recorded: DroidPatchState;
  if (!state) {
    const modelPresent = Object.prototype.hasOwnProperty.call(config, 'model');
    // A selection of a leftover entry is not the user's to restore, and a
    // settings object holding nothing else was ours.
    const leftoverSessionDefault = existingSessionDefaultSettings !== undefined
      && typeof existingSessionDefaultSettings['model'] === 'string'
      && managedIdSet.has(existingSessionDefaultSettings['model']);
    const sessionDefaultSettingsPresent = existingSessionDefaultSettings !== undefined
      && !(leftoverSessionDefault && Object.keys(existingSessionDefaultSettings).length === 1);
    const sessionDefaultModelPresent = existingSessionDefaultSettings !== undefined
      && Object.prototype.hasOwnProperty.call(existingSessionDefaultSettings, 'model')
      && !leftoverSessionDefault;
    recorded = {
      version: 2,
      configExisted,
      customModelsPresent: userCustomModelsPresent,
      modelPresent,
      ...(modelPresent ? { modelValue: config['model'] } : {}),
      sessionDefaultSettingsPresent,
      sessionDefaultModelPresent,
      ...(sessionDefaultModelPresent
        ? { sessionDefaultModelValue: existingSessionDefaultSettings['model'] }
        : {}),
      managedModelIds: pendingModelIds,
    };
    writeDroidPatchState(filePath, recorded);
  } else if (managedIds.join('\n') !== pendingModelIds.join('\n')) {
    recorded = { ...state, managedModelIds: pendingModelIds };
    writeDroidPatchState(filePath, recorded);
  } else {
    recorded = state;
  }

  let selectedId: string | undefined;
  if (t.legacy) {
    selectedId = DROID_ROUTED_MODEL_ID;
  } else {
    selectedId = (entries.find((entry) => entry.model === pick.selected) ?? entries[0])?.id;
  }

  const nextCustomModels = [...customModels.filter((model) => !ours(model)), ...entries];
  if (nextCustomModels.length > 0 || userCustomModelsPresent) config['customModels'] = nextCustomModels;
  else delete config['customModels'];
  if (selectedId) {
    const sessionDefaultSettings = existingSessionDefaultSettings ?? {};
    sessionDefaultSettings['model'] = selectedId;
    config['sessionDefaultSettings'] = sessionDefaultSettings;
  } else if (previousEntry && existingSessionDefaultSettings) {
    // No entry replaces the one selected (the gateway serves no text models,
    // or the state was lost and none loaded): a selection of a removed entry
    // would leave Droid on nothing, so it goes back to the user's own.
    if (recorded.sessionDefaultModelPresent) existingSessionDefaultSettings['model'] = recorded.sessionDefaultModelValue;
    else delete existingSessionDefaultSettings['model'];
    if (!recorded.sessionDefaultSettingsPresent && Object.keys(existingSessionDefaultSettings).length === 0) {
      delete config['sessionDefaultSettings'];
    }
  }
  writeJsonFile(filePath, config);
  if (recorded.managedModelIds.join('\n') !== managedModelIds.join('\n')) {
    writeDroidPatchState(filePath, { ...recorded, managedModelIds });
  }
}

function removeDroidConfigPatch(patch: DroidConfigPatchDef, wslTargetsFile?: string): boolean {
  let changed = removeDroidModelFromFile(expandTilde(patch.configPath), patch);
  if (patch.installProbe === 'droid') {
    changed = removeWslInstalls('droid', wslTargetsFile, (target) => (
      removeDroidModelFromFile(target.configPath, patch)
    )) || changed;
  }
  return changed;
}

function removeDroidModelFromFile(filePath: string, patch: DroidConfigPatchDef): boolean {
  const state = readDroidPatchState(filePath);
  if (!state) return false;
  const config = tryReadConfigPatchFile(filePath);
  if (!config) {
    deleteDroidPatchState(filePath);
    return true;
  }
  backupConfigFile(filePath);

  let changed = false;
  const customModels = config['customModels'];
  if (Array.isArray(customModels)) {
    const managed = new Set(state.managedModelIds);
    const filtered = customModels.filter((model) => !isManagedDroidModel(model, patch, managed));
    if (filtered.length !== customModels.length) {
      if (filtered.length === 0 && !state.customModelsPresent) delete config['customModels'];
      else config['customModels'] = filtered;
      changed = true;
    }
  }
  const sessionDefaultSettings = droidSessionDefaultSettings(config, filePath);
  const sessionDefaultModel = sessionDefaultSettings?.['model'];
  const managedSessionDefault = sessionDefaultModel === DROID_ROUTED_MODEL_ID
    || (typeof sessionDefaultModel === 'string' && state.managedModelIds.includes(sessionDefaultModel));
  if (managedSessionDefault && sessionDefaultSettings) {
    if (state.sessionDefaultModelPresent) {
      sessionDefaultSettings['model'] = state.sessionDefaultModelValue;
    } else {
      delete sessionDefaultSettings['model'];
    }
    if (!state.sessionDefaultSettingsPresent && Object.keys(sessionDefaultSettings).length === 0) {
      delete config['sessionDefaultSettings'];
    }
    changed = true;
  }
  const modelPresent = Object.prototype.hasOwnProperty.call(config, 'model');
  const topLevelModel = config['model'];
  const managedTopLevelModel = topLevelModel === patch.providerKey
    || (typeof topLevelModel === 'string' && state.managedModelIds.includes(topLevelModel));
  if (managedTopLevelModel || (managedSessionDefault && !modelPresent && state.modelPresent)) {
    if (state.modelPresent) config['model'] = state.modelValue;
    else delete config['model'];
    changed = true;
  }

  if (!state.configExisted && Object.keys(config).length === 0) {
    unlinkSync(filePath);
  } else if (changed) {
    writeJsonFile(filePath, config);
  }
  deleteDroidPatchState(filePath);
  return changed;
}

// --- Codex CLI (`~/.codex/config.toml`) ---
//
// The file edits live in config-patch/codex.ts; this runs them per install.

function applyCodexConfigPatch(patch: CodexConfigPatchDef, t: ResolvedTarget, wslTargetsFile?: string): void {
  applyToolPatch({
    tool: 'codex',
    probe: patch.installProbe,
    template: patch.baseURL,
    native: { configPath: expandTilde(patch.configPath) },
    posix: { configPath: patch.configPath },
    t,
    wslTargetsFile,
    write: (paths, url) => applyCodexProviderToFile(paths.configPath, patch, url, t),
  });
}

/**
 * The part of a patch that runs other programs, awaited after
 * `writeConfigPatch`: for Codex, the catalog listing the gateway's models,
 * built and checked by the Codex on this machine. It lands only while the
 * config is still the one `writeConfigPatch` wrote and `isCurrent()` holds, so
 * a newer patch or a disconnect in the meantime wins. A no-op for other formats.
 */
export async function finishConfigPatch(
  patch: ConfigPatchDef,
  target: ConfigPatchTarget | number,
  options: { isCurrent?: () => boolean; onNotice?: (message: string) => void } = {},
): Promise<void> {
  await finishConfigPatchWithCapabilities(patch, target, options);
}

/** Like finishConfigPatch, reporting catalog windows only when Codex actually uses them. */
export async function finishConfigPatchWithCapabilities(
  patch: ConfigPatchDef,
  target: ConfigPatchTarget | number,
  options: { isCurrent?: () => boolean; onNotice?: (message: string) => void } = {},
): Promise<WrittenModels['capabilities']> {
  if (patch.format !== 'codex') return undefined;
  return finishCodexConfigPatch(patch, resolveTarget(target), options);
}

function removeCodexConfigPatch(patch: CodexConfigPatchDef, wslTargetsFile?: string): boolean {
  let changed = removeCodexProviderFromFile(expandTilde(patch.configPath), patch);
  if (patch.installProbe === 'codex') {
    changed = removeWslInstalls('codex', wslTargetsFile, (target) => removeCodexProviderFromFile(target.configPath, patch)) || changed;
  }
  return changed;
}

// --- pi (`~/.pi/agent/models.json` + `~/.pi/agent/settings.json`) ---
//
// pi discovers custom providers from models.json and picks the default
// provider/model from settings.json. The apiKey is a placeholder — the buyer
// proxy is keyless, but pi hides models that have no credential at all.

function applyPiConfigPatch(patch: PiConfigPatchDef, t: ResolvedTarget, wslTargetsFile?: string): void {
  const native = { configPath: expandTilde(patch.configPath), settingsPath: expandTilde(patch.settingsPath) };
  applyToolPatch({
    // Prime Agent uses pi's file format with its own install probe.
    tool: patch.installProbe ?? 'pi',
    probe: patch.installProbe,
    template: patch.baseURL,
    native,
    posix: { configPath: patch.configPath, settingsPath: patch.settingsPath },
    t,
    wslTargetsFile,
    write: (paths, url) => applyPiProviderToFiles(paths.configPath, paths.settingsPath ?? native.settingsPath, patch, url, t),
  });
}

// Pi records its changelog version on the first interactive launch and
// upgrades. This is per install (including WSL), not a live binary probe.
// With no evidence of override support, respect the shared reserve.
function supportsPiModelOverrides(settings: JsonObject): boolean {
  const version = settings['lastChangelogVersion'];
  const match = typeof version === 'string' && /^(\d+)\.(\d+)\.\d+$/.exec(version);
  return !!match && (Number(match[1]) > 0 || Number(match[2]) >= 86);
}

function piCompatibleTarget(t: ResolvedTarget, settings: JsonObject): ResolvedTarget {
  if (t.legacy || !t.modelsLoaded || supportsPiModelOverrides(settings)) return t;
  const compaction = asObject(settings['compaction']);
  if (compaction['enabled'] === false) return t;
  const reserve = compaction['reserveTokens'];
  const tokens = typeof reserve === 'number' && Number.isSafeInteger(reserve) && reserve >= 0 ? reserve : 16_384;
  const usable = (model: ConfigPatchModel) => modelContextWindow(model) > tokens;
  const models = t.models.filter(usable);
  const unlistedModels = t.unlistedModels.filter(usable);
  if (models.length === t.models.length && unlistedModels.length === t.unlistedModels.length) return t;
  const modelIds = models.map((model) => model.id);
  const { defaultModel, ...rest } = t;
  return { ...rest, models, modelIds, unlistedModels, ...(defaultModel && modelIds.includes(defaultModel) ? { defaultModel } : {}) };
}

function readPiSelection(settingsPath: string, settings: JsonObject): JsonObject {
  const saved = readSelection(settingsPath);
  if (!saved['piCompactionBeforeWrite']) return saved;
  const overrides = asObject(asObject(settings['compaction'])['modelOverrides']);
  const managed = asObject(saved['piCompaction']);
  const fields = ['reserveTokens', 'keepRecentTokens'] as const;
  // A previous refresh may have stopped between the two files. Reconcile
  // per field against what actually landed, preserving later user edits.
  for (const [key, state] of Object.entries(asObject(saved['piCompactionBeforeWrite']))) {
    const entry = asObject(overrides[key]);
    for (const field of fields) {
      const prior = asObject(asObject(state)[field]);
      if (prior['written'] !== undefined && entry[field] === prior['written']) {
        managed[key] = { ...asObject(managed[key]), [field]: prior };
      }
    }
  }
  delete saved['piCompactionBeforeWrite'];
  saved['piCompaction'] = managed;
  return saved;
}

function applyPiProviderToFiles(modelsPath: string, settingsPath: string, patch: PiConfigPatchDef, baseURL: string, t: ResolvedTarget): void {
  backupConfigFile(modelsPath);
  const previousModels = existsSync(modelsPath) ? readFileSync(modelsPath, 'utf8') : null;
  const config: JsonObject = previousModels === null ? {} : parseJsoncObject(previousModels, modelsPath);
  backupConfigFile(settingsPath);
  const settings = readConfigPatchFile(settingsPath);
  const compatible = piCompatibleTarget(t, settings);
  const pick = pickModel(compatible, settings['defaultProvider'] === patch.providerKey ? settings['defaultModel'] : undefined);
  if (!pick.models.length && t.models.length) {
    throw new Error('No model fits the current compaction reserve. Run Pi 0.86 or later once and reconnect to enable per-model budgets.');
  }
  const providers = (config['providers'] && typeof config['providers'] === 'object' && !Array.isArray(config['providers']))
    ? config['providers'] as JsonObject
    : {};
  providers[patch.providerKey] = {
    baseUrl: baseURL,
    api: patch.api,
    apiKey: t.apiKey,
    ...(patch.originator ? { headers: { originator: patch.originator } } : {}),
    models: t.modelsLoaded
      ? pick.models.map((model) => ({
        id: model.id,
        name: modelLabel(model),
        ...(model.reasoning ? { reasoning: true } : {}),
        contextWindow: modelContextWindow(model),
        maxTokens: modelMaxOutputTokens(model),
      }))
      : savedList(asObject(providers[patch.providerKey])['models']),
  };
  config['providers'] = providers;

  const saved = readPiSelection(settingsPath, settings);
  const previousSelection = structuredClone(saved);
  const selected = pick.selected;
  if (selected) {
    if (settings['defaultProvider'] !== patch.providerKey && !isAntseedPiProvider(settings['defaultProvider'])) {
      // Removing one of the shared Pi providers can temporarily leave both keys absent.
      const selection = pickKeys(settings, ['defaultProvider', 'defaultModel']);
      if (Object.keys(selection).length > 0) {
        delete saved['defaultProvider'];
        delete saved['defaultModel'];
        Object.assign(saved, selection);
      }
    }
    settings['defaultProvider'] = patch.providerKey;
    settings['defaultModel'] = selected;
  }
  // Keep the previous ownership alongside the next one until settings land.
  // A denied settings write must leave disconnect able to undo the old values.
  const before = { ...asObject(saved['piCompaction']) };
  if (t.modelsLoaded) {
    const models = !t.legacy && supportsPiModelOverrides(settings) ? pick.models : [];
    updatePiCompaction(settings, saved, patch.providerKey, models);
  }
  const staging = t.modelsLoaded && Object.keys(before).length > 0
    && JSON.stringify(before) !== JSON.stringify(saved['piCompaction']);
  writeJsonFile(modelsPath, config);
  let selectionWritten = false;
  try {
    rememberSelection(settingsPath, staging ? { ...saved, piCompactionBeforeWrite: before } : saved);
    selectionWritten = true;
    writeJsonFile(settingsPath, settings);
  } catch (error) {
    // Pi reads the two files together. Keep the last working pair, including
    // any user edits since the first-connect backup.
    if (previousModels === null) unlinkSync(modelsPath);
    else writePrivateFile(modelsPath, previousModels);
    if (selectionWritten) rememberSelection(settingsPath, previousSelection);
    throw error;
  }
  // The new budgets are live now, even if clearing the staging record fails.
  if (staging) rememberSelection(settingsPath, saved);
}

// Pi 0.86+ looks up each budget by the active provider/model, including on an
// in-app switch. Pi and GooeyPi share settings, so reconcile only this provider.
// Remember individual fields, not whole entries: keep edits made while connected.
function updatePiCompaction(settings: JsonObject, saved: JsonObject, provider: string, models: readonly ConfigPatchModel[]): void {
  const compaction = asObject(settings['compaction']);
  const overrides = asObject(compaction['modelOverrides']);
  const managed = asObject(saved['piCompaction']);
  const fields = ['reserveTokens', 'keepRecentTokens'] as const;
  const prefix = `${provider}/`;
  if (!models.length && !Object.keys(managed).some((key) => key.startsWith(prefix))) return;
  for (const [key, state] of Object.entries(managed)) {
    if (!key.startsWith(prefix)) continue;
    const entry = asObject(overrides[key]);
    for (const field of fields) {
      const prior = asObject(asObject(state)[field]);
      if (prior['written'] === undefined || entry[field] !== prior['written']) continue;
      if (prior['previous'] === undefined) delete entry[field];
      else entry[field] = prior['previous'];
    }
    if (Object.keys(entry).length === 0) delete overrides[key];
    delete managed[key];
  }

  for (const model of models) {
    const key = `${provider}/${model.id}`;
    const entry = asObject(overrides[key]);
    const budget = (field: typeof fields[number], fallback: number): number => {
      const value = entry[field] ?? compaction[field];
      return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
    };
    // Match the chat: leave room for a reply, then at most half the prompt
    // budget for recent history so the summary and next message also fit.
    const window = modelContextWindow(model);
    const reserve = budget('reserveTokens', 16_384);
    const keep = budget('keepRecentTokens', 20_000);
    const reserveTokens = Math.min(Math.floor(window / 2), Math.max(reserve, modelMaxOutputTokens(model)));
    const keepRecentTokens = Math.min(keep, Math.floor((window - reserveTokens) / 2));
    const state: JsonObject = {};
    for (const field of fields) {
      const written = field === 'reserveTokens' ? reserveTokens : keepRecentTokens;
      if (written === (field === 'reserveTokens' ? reserve : keep)) continue;
      state[field] = { previous: entry[field], written };
      entry[field] = written;
    }
    if (Object.keys(state).length > 0) {
      overrides[key] = entry;
      managed[key] = state;
    }
  }
  if (Object.keys(managed).length > 0) saved['piCompaction'] = managed;
  else delete saved['piCompaction'];
  if (Object.keys(overrides).length > 0) compaction['modelOverrides'] = overrides;
  else delete compaction['modelOverrides'];
  if (Object.keys(compaction).length > 0) settings['compaction'] = compaction;
  else delete settings['compaction'];
}

/** pi and GooeyPi share these files, each with its own provider. Any other name is the user's. */
function isAntseedPiProvider(provider: unknown): boolean {
  return provider === 'antseed' || provider === 'antseed-gooeypi';
}

function removePiConfigPatch(patch: PiConfigPatchDef, wslTargetsFile?: string): boolean {
  let changed = removePiProviderFromFiles(expandTilde(patch.configPath), expandTilde(patch.settingsPath), patch);
  if (patch.installProbe) {
    changed = removeWslInstalls(patch.installProbe, wslTargetsFile, (target) =>
      removePiProviderFromFiles(target.configPath, target.settingsPath ?? '', patch)) || changed;
  }
  return changed;
}

function removePiProviderFromFiles(modelsPath: string, settingsPath: string, patch: PiConfigPatchDef): boolean {
  let changed = false;
  const config = tryReadConfigPatchFile(modelsPath);
  const providers = config?.['providers'];
  if (config && providers && typeof providers === 'object' && !Array.isArray(providers) && (patch.providerKey in (providers as JsonObject))) {
    backupConfigFile(modelsPath);
    delete (providers as JsonObject)[patch.providerKey];
    writeJsonFile(modelsPath, config);
    changed = true;
  }
  const settings = tryReadConfigPatchFile(settingsPath);
  const otherConnected = Object.keys(asObject(config?.['providers'])).some(isAntseedPiProvider);
  if (settingsPath) {
    const saved = settings ? readPiSelection(settingsPath, settings) : readSelection(settingsPath);
    if (settings) {
      const before = JSON.stringify(settings);
      updatePiCompaction(settings, saved, patch.providerKey, []);
      if (settings['defaultProvider'] === patch.providerKey) {
        delete settings['defaultProvider'];
        delete settings['defaultModel'];
      }
      if (!otherConnected && settings['defaultProvider'] === undefined) {
        Object.assign(settings, pickKeys(saved, ['defaultProvider', 'defaultModel']));
      }
      if (JSON.stringify(settings) !== before) {
        backupConfigFile(settingsPath);
        writeJsonFile(settingsPath, settings);
        changed = true;
      }
    }
    if (otherConnected) rememberSelection(settingsPath, saved);
    else forgetSelection(settingsPath);
  }
  return changed;
}

/** What a writer keeps when the model list could not be read: the entries it wrote last time. */
function savedList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asObject(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

// --- Crush (`~/.config/crush/crush.json`) ---
//
// Crush takes custom endpoints as a `providers` map entry with
// `type: "openai-compat"`; the default model selection lives under
// `models.large` / `models.small` as `{ provider, model }`.

function applyCrushConfigPatch(patch: CrushConfigPatchDef, t: ResolvedTarget, wslTargetsFile?: string): void {
  applyToolPatch({
    tool: 'crush',
    probe: patch.installProbe,
    template: patch.baseURL,
    native: { configPath: expandTilde(patch.configPath) },
    posix: { configPath: patch.wslConfigPath ?? patch.configPath },
    t,
    wslTargetsFile,
    write: (paths, url) => applyCrushProviderToFile(paths.configPath, patch, url, t),
  });
}

function applyCrushProviderToFile(filePath: string, patch: CrushConfigPatchDef, baseURL: string, t: ResolvedTarget): void {
  backupConfigFile(filePath);
  const config = readConfigPatchFile(filePath);
  const providers = asObject(config['providers']);
  const models = asObject(config['models']);
  const sizes = ['large', 'small'] as const;
  const ownedSizes = sizes.map((size) => asObject(models[size])['provider'] === patch.providerKey);
  const pick = pickModels(t, sizes.map((size, index) => (ownedSizes[index] ? asObject(models[size])['model'] : undefined)));
  providers[patch.providerKey] = {
    type: 'openai-compat',
    name: patch.providerName,
    base_url: baseURL,
    api_key: t.apiKey,
    models: t.modelsLoaded
      ? pick.models.map((model) => ({
        id: model.id,
        name: modelLabel(model),
        context_window: modelContextWindow(model),
        default_max_tokens: modelMaxOutputTokens(model),
        ...(model.reasoning
          ? { can_reason: true, reasoning_levels: [...CONNECTED_APP_REASONING_LEVELS], default_reasoning_effort: CONNECTED_APP_DEFAULT_REASONING }
          : {}),
      }))
      : savedList(asObject(providers[patch.providerKey])['models']),
  };
  config['providers'] = providers;
  const replaced: JsonObject = {};
  sizes.forEach((size, index) => {
    const selected = pick.selected[index];
    if (!selected) return;
    if (!ownedSizes[index] && models[size] !== undefined) replaced[size] = models[size];
    models[size] = { provider: patch.providerKey, model: selected };
  });
  if (Object.keys(replaced).length > 0) rememberSelection(filePath, { ...readSelection(filePath), ...replaced });
  if (Object.keys(models).length > 0) config['models'] = models;
  writeJsonFile(filePath, config);
}

function removeCrushConfigPatch(patch: CrushConfigPatchDef, wslTargetsFile?: string): boolean {
  let changed = removeCrushProviderFromFile(expandTilde(patch.configPath), patch);
  if (patch.installProbe === 'crush') {
    changed = removeWslInstalls('crush', wslTargetsFile, (target) => removeCrushProviderFromFile(target.configPath, patch)) || changed;
  }
  return changed;
}

function removeCrushProviderFromFile(filePath: string, patch: CrushConfigPatchDef): boolean {
  const config = tryReadConfigPatchFile(filePath);
  if (!config) return false;
  let changed = false;
  const providers = config['providers'];
  if (providers && typeof providers === 'object' && !Array.isArray(providers) && (patch.providerKey in (providers as JsonObject))) {
    delete (providers as JsonObject)[patch.providerKey];
    changed = true;
  }
  const models = config['models'];
  const saved = readSelection(filePath);
  if (models && typeof models === 'object' && !Array.isArray(models)) {
    for (const size of ['large', 'small']) {
      const entry = (models as JsonObject)[size];
      if (entry && typeof entry === 'object' && (entry as JsonObject)['provider'] === patch.providerKey) {
        delete (models as JsonObject)[size];
        if (saved[size] !== undefined) (models as JsonObject)[size] = saved[size];
        changed = true;
      }
    }
    if (Object.keys(models as JsonObject).length === 0) delete config['models'];
  }
  if (!changed) {
    forgetSelection(filePath);
    return false;
  }
  backupConfigFile(filePath);
  writeJsonFile(filePath, config);
  forgetSelection(filePath);
  return true;
}

// --- goose (`~/.config/goose/config.yaml`): the writer lives in config-patch/goose.ts ---

function applyGooseConfigPatch(patch: GooseConfigPatchDef, t: ResolvedTarget, wslTargetsFile?: string): void {
  applyToolPatch({
    tool: 'goose',
    probe: patch.installProbe,
    template: patch.baseURL,
    native: { configPath: expandTilde(patch.configPath) },
    posix: { configPath: patch.wslConfigPath ?? patch.configPath },
    t,
    wslTargetsFile,
    write: (paths, url) => applyGooseProviderToFile(paths.configPath, patch, url, t),
  });
}

function removeGooseConfigPatch(patch: GooseConfigPatchDef, wslTargetsFile?: string): boolean {
  let changed = removeGooseProviderFromFile(expandTilde(patch.configPath), patch, []);
  if (patch.installProbe === 'goose') {
    // The WSL config carries the gateway address rather than a loopback
    // host, so the recorded host joins the ownership check.
    changed = removeWslInstalls('goose', wslTargetsFile, (target) => removeGooseProviderFromFile(target.configPath, patch, [target.host])) || changed;
  }
  return changed;
}

// --- Hermes Agent (`~/.hermes/config.yaml`) ---

function readHermesConfigDocument(filePath: string): Document.Parsed {
  const document = existsSync(filePath)
    ? parseDocument(readFileSync(filePath, 'utf8'))
    : parseDocument('{}\n');
  if (document.errors.length > 0) {
    throw new Error(`Unable to parse Hermes config: ${document.errors[0]!.message}`);
  }
  return document;
}

function writeHermesConfigDocument(filePath: string, document: Document.Parsed): void {
  const dir = path.dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writePrivateFile(filePath, document.toString());
}

function applyHermesConfigPatch(patch: HermesConfigPatchDef, t: ResolvedTarget): void {
  const filePath = expandTilde(patch.configPath);
  const document = readHermesConfigDocument(filePath);
  backupConfigFile(filePath);
  const saved = asObject(asObject(asObject(document.toJS())['providers'])[patch.providerKey]);
  const pick = pickModel(
    t,
    document.getIn(['model', 'provider']) === patch.providerKey ? document.getIn(['model', 'default']) : undefined,
  );
  const selected = pick.selected;
  // The provider's default is the model Hermes is on; a list that could not
  // be read keeps the one written with it.
  const providerDefault = selected ?? (t.modelsLoaded ? undefined : saved['default_model']);
  const models = t.modelsLoaded
    ? Object.fromEntries(pick.models.map((model) => [model.id, {
      context_length: modelContextWindow(model),
    }]))
    : asObject(saved['models']);
  document.setIn(['providers', patch.providerKey], {
    name: HERMES_PROVIDER_NAME,
    api: t.baseUrl(patch.baseURL),
    ...(t.legacy ? {} : { api_key: t.apiKey }),
    transport: 'chat_completions',
    extra_headers: {
      originator: 'hermes',
    },
    // A provider with an api_key otherwise replaces this list with the
    // gateway's whole /v1/models, image, video and speech models included,
    // so a gateway serving no text models gets an empty list with discovery
    // off. With no list read and none kept, discovery stays on so Hermes
    // still finds models; a kept earlier list (models didn't load this time)
    // still turns it off. Legacy entries list only the alias, so they keep it
    // on too.
    ...(!t.legacy && (t.modelsLoaded || Object.keys(models).length > 0) ? { discover_models: false } : {}),
    ...(providerDefault ? { default_model: providerDefault } : {}),
    models,
  });
  if (selected) {
    const currentModel = document.toJS()?.['model'] as unknown;
    if (typeof currentModel === 'string') {
      // `model: <name>` is Hermes's short form; the keys below need the long one.
      rememberSelection(filePath, { model: currentModel });
      document.delete('model');
    } else if (document.getIn(['model', 'provider']) !== patch.providerKey) {
      rememberSelection(filePath, pickKeys(asObject(currentModel), HERMES_SELECTION_KEYS));
    }
    document.setIn(['model', 'provider'], patch.providerKey);
    document.setIn(['model', 'default'], selected);
    document.setIn(['model', 'base_url'], '');
    document.setIn(['model', 'api_mode'], 'chat_completions');
  }
  writeHermesConfigDocument(filePath, document);
}

const HERMES_PROVIDER_NAME = 'Antseed';
const HERMES_SELECTION_KEYS = ['provider', 'default', 'base_url', 'api_mode'];

/** Our provider entry: legacy ones point at the loopback buyer proxy; gateway
    ones may point anywhere, so the managed display name identifies them. */
function ownsHermesProvider(document: Document.Parsed, patch: HermesConfigPatchDef): boolean {
  const providerApi = document.getIn(['providers', patch.providerKey, 'api']);
  if (typeof providerApi === 'string' && /^https?:\/\/(localhost|127\.0\.0\.1):\d+\/v1\/?$/.test(providerApi)) return true;
  return typeof providerApi === 'string'
    && document.getIn(['providers', patch.providerKey, 'name']) === HERMES_PROVIDER_NAME;
}

function removeHermesConfigPatch(patch: HermesConfigPatchDef): boolean {
  const filePath = expandTilde(patch.configPath);
  if (!existsSync(filePath)) return false;
  const document = readHermesConfigDocument(filePath);
  if (!ownsHermesProvider(document, patch)) return false;

  let changed = document.deleteIn(['providers', patch.providerKey]);
  const saved = readSelection(filePath);
  if (document.getIn(['model', 'provider']) === patch.providerKey) {
    for (const key of HERMES_SELECTION_KEYS) {
      changed = document.deleteIn(['model', key]) || changed;
    }
    if (typeof saved['model'] === 'string') {
      document.set('model', saved['model']);
    } else {
      for (const key of HERMES_SELECTION_KEYS) {
        if (saved[key] !== undefined) document.setIn(['model', key], saved[key]);
      }
      if (Object.keys(asObject(document.toJS()?.['model'])).length === 0) document.delete('model');
    }
  }
  if (Object.keys(asObject(document.toJS()?.['providers'])).length === 0) document.delete('providers');
  if (changed) {
    backupConfigFile(filePath);
    writeHermesConfigDocument(filePath, document);
  }
  forgetSelection(filePath);
  return changed;
}

// --- Zed (`~/.config/zed/settings.json`) ---
//
// Zed takes custom endpoints under `language_models.openai_compatible`,
// keyed by provider name; the agent's default model references that name.
// Zed has no settings field for the key: it asks for the provider's API key
// once in its UI and keeps it in the OS keychain (or reads the
// `<PROVIDER>_API_KEY` env var), so the gateway key is NOT written here. The
// caller provides that step: the desktop marks a connected Zed "Paste key in
// Zed" and shows the key to copy until the user confirms it is pasted. Any
// value satisfies the legacy keyless proxy the CLI connects Zed to.

function applyZedConfigPatch(patch: ZedConfigPatchDef, t: ResolvedTarget): void {
  const filePath = expandTilde(patch.configPath);
  backupConfigFile(filePath);
  const config = readConfigPatchFile(filePath);
  const languageModels = asObject(config['language_models']);
  const compatible = asObject(languageModels['openai_compatible']);
  const agent = asObject(config['agent']);
  const current = asObject(agent['default_model']);
  const pick = pickModel(t, current['provider'] === patch.providerName ? current['model'] : undefined);
  compatible[patch.providerName] = {
    api_url: t.baseUrl(patch.baseURL),
    available_models: t.modelsLoaded
      ? pick.models.map((model) => (
        { name: model.id, display_name: modelLabel(model), max_tokens: modelContextWindow(model) }
      ))
      : savedList(asObject(compatible[patch.providerName])['available_models']),
  };
  languageModels['openai_compatible'] = compatible;
  config['language_models'] = languageModels;
  const selected = pick.selected;
  if (selected) {
    if (current['provider'] !== patch.providerName) rememberSelection(filePath, pickKeys(agent, ['default_model']));
    agent['default_model'] = {
      provider: patch.providerName,
      model: selected,
    };
  }
  if (Object.keys(agent).length > 0) config['agent'] = agent;
  writeJsonFile(filePath, config);
}

function removeZedConfigPatch(patch: ZedConfigPatchDef): boolean {
  const filePath = expandTilde(patch.configPath);
  const config = tryReadConfigPatchFile(filePath);
  if (!config) return false;
  let changed = false;
  const languageModels = config['language_models'];
  const compatible = languageModels && typeof languageModels === 'object' && !Array.isArray(languageModels)
    ? (languageModels as JsonObject)['openai_compatible']
    : undefined;
  if (compatible && typeof compatible === 'object' && !Array.isArray(compatible) && (patch.providerName in (compatible as JsonObject))) {
    delete (compatible as JsonObject)[patch.providerName];
    if (Object.keys(compatible as JsonObject).length === 0) {
      delete (languageModels as JsonObject)['openai_compatible'];
      if (Object.keys(languageModels as JsonObject).length === 0) delete config['language_models'];
    }
    changed = true;
  }
  const agent = config['agent'];
  const saved = readSelection(filePath);
  if (agent && typeof agent === 'object' && !Array.isArray(agent)) {
    const defaultModel = (agent as JsonObject)['default_model'];
    if (defaultModel && typeof defaultModel === 'object' && (defaultModel as JsonObject)['provider'] === patch.providerName) {
      delete (agent as JsonObject)['default_model'];
      Object.assign(agent as JsonObject, pickKeys(saved, ['default_model']));
      if (Object.keys(agent as JsonObject).length === 0) delete config['agent'];
      changed = true;
    }
  }
  if (changed) {
    backupConfigFile(filePath);
    writeJsonFile(filePath, config);
  }
  forgetSelection(filePath);
  return changed;
}

// --- Claude Code CLI (`~/.claude/settings.json`) ---
//
// Claude Code reads gateway settings from its user settings `env` block. The
// sidecar records only the env/model values Antseed replaces so disconnect
// restores the user's prior state without rolling back unrelated settings.

const CLAUDE_CODE_SOURCE = 'claude-code';
const CLAUDE_CODE_SOURCE_HEADER = `x-antseed-system-proxy-source: ${CLAUDE_CODE_SOURCE}`;
const CLAUDE_CODE_MANAGED_ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_CUSTOM_HEADERS',
] as const;

type ClaudeCodeManagedEnvKey = typeof CLAUDE_CODE_MANAGED_ENV_KEYS[number];

type ClaudeCodeSavedValue = {
  readonly present: boolean;
  readonly value?: unknown;
};

type ClaudeCodePatchState = {
  readonly version: 1;
  readonly configExisted: boolean;
  readonly envPresent: boolean;
  readonly env: Readonly<Record<ClaudeCodeManagedEnvKey, ClaudeCodeSavedValue>>;
  readonly model: ClaudeCodeSavedValue;
  /** What the last gateway patch wrote, so removal recognizes a real key,
      a remote base URL, and real model ids. Absent for legacy patches. */
  readonly written?: ClaudeCodeWritten;
  /** What refreshes not yet confirmed may have left on disk: any of these, until a write lands. */
  readonly previousWritten?: readonly ClaudeCodeWritten[];
};

type ClaudeCodeWritten = {
  readonly baseUrl: string;
  readonly authTokenSha256: string;
  readonly models: readonly string[];
};

function readClaudeCodeWritten(raw: unknown): ClaudeCodeWritten | undefined {
  const value = asObject(raw);
  if (typeof value['baseUrl'] !== 'string' || typeof value['authTokenSha256'] !== 'string') return undefined;
  const models = Array.isArray(value['models'])
    ? value['models'].filter((model): model is string => typeof model === 'string')
    : [];
  return { baseUrl: value['baseUrl'], authTokenSha256: value['authTokenSha256'], models };
}

function claudeCodePatchStatePath(filePath: string): string {
  return `${filePath}.antseed.state.json`;
}

function savedValue(source: JsonObject, key: string): ClaudeCodeSavedValue {
  return Object.prototype.hasOwnProperty.call(source, key)
    ? { present: true, value: source[key] }
    : { present: false };
}

function readSavedValue(raw: unknown, statePath: string, key: string): ClaudeCodeSavedValue {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof (raw as JsonObject)['present'] !== 'boolean') {
    throw new Error(`Invalid Antseed Claude Code restore value ${key} at ${statePath}`);
  }
  const value = raw as JsonObject;
  return value['present'] ? { present: true, value: value['value'] } : { present: false };
}

function readClaudeCodePatchState(filePath: string): ClaudeCodePatchState | null {
  const statePath = claudeCodePatchStatePath(filePath);
  const state = tryReadConfigPatchFile(statePath);
  if (!state) return null;
  const env = state['env'];
  if (state['version'] !== 1
    || typeof state['configExisted'] !== 'boolean'
    || typeof state['envPresent'] !== 'boolean'
    || !env || typeof env !== 'object' || Array.isArray(env)) {
    throw new Error(`Invalid Antseed Claude Code restore state at ${statePath}`);
  }
  const savedEnv = Object.fromEntries(CLAUDE_CODE_MANAGED_ENV_KEYS.map((key) => [
    key,
    readSavedValue((env as JsonObject)[key], statePath, key),
  ])) as Record<ClaudeCodeManagedEnvKey, ClaudeCodeSavedValue>;
  const written = readClaudeCodeWritten(state['written']);
  const previousWritten = (Array.isArray(state['previousWritten']) ? state['previousWritten'] : [])
    .map(readClaudeCodeWritten)
    .filter((entry): entry is ClaudeCodeWritten => entry !== undefined);
  return {
    version: 1,
    configExisted: state['configExisted'],
    envPresent: state['envPresent'],
    env: savedEnv,
    model: readSavedValue(state['model'], statePath, 'model'),
    ...(written ? { written } : {}),
    ...(previousWritten.length > 0 ? { previousWritten } : {}),
  };
}

function writeClaudeCodePatchState(filePath: string, state: ClaudeCodePatchState): void {
  writeJsonFile(claudeCodePatchStatePath(filePath), state as unknown as JsonObject);
}

function deleteClaudeCodePatchState(filePath: string): void {
  try {
    unlinkSync(claudeCodePatchStatePath(filePath));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

function claudeCodeEnv(config: JsonObject, filePath: string): JsonObject | undefined {
  const env = config['env'];
  if (env === undefined) return undefined;
  if (!env || typeof env !== 'object' || Array.isArray(env)) {
    throw new Error(`Claude Code env at ${filePath} must be an object`);
  }
  return env as JsonObject;
}

function applyClaudeCodeConfigPatch(patch: ClaudeCodeConfigPatchDef, t: ResolvedTarget, wslTargetsFile?: string): void {
  applyToolPatch({
    tool: 'claude',
    probe: patch.installProbe,
    template: patch.baseURL,
    native: { configPath: expandTilde(patch.configPath) },
    posix: { configPath: patch.configPath },
    t,
    wslTargetsFile,
    write: (paths, url) => applyClaudeCodeSettingsToFile(paths.configPath, patch, url, t),
  });
}

function applyClaudeCodeSettingsToFile(filePath: string, patch: ClaudeCodeConfigPatchDef, baseURL: string, t: ResolvedTarget): void {
  const configExisted = existsSync(filePath);
  backupConfigFile(filePath);
  const config = readConfigPatchFile(filePath);
  const existingEnv = claudeCodeEnv(config, filePath);
  let state = readClaudeCodePatchState(filePath);
  if (!state) {
    const envSource = existingEnv ?? {};
    state = {
      version: 1,
      configExisted,
      envPresent: existingEnv !== undefined,
      env: Object.fromEntries(CLAUDE_CODE_MANAGED_ENV_KEYS.map((key) => [key, savedValue(envSource, key)])) as Record<ClaudeCodeManagedEnvKey, ClaudeCodeSavedValue>,
      model: savedValue(config, 'model'),
    };
    writeClaudeCodePatchState(filePath, state);
  }

  const env = existingEnv ?? {};
  env['ANTHROPIC_BASE_URL'] = baseURL;
  // Bearer auth (Authorization header); an empty ANTHROPIC_API_KEY keeps
  // Claude Code from also sending x-api-key, which gateways reject.
  const authToken = t.legacy ? patch.providerKey : t.apiKey;
  env['ANTHROPIC_AUTH_TOKEN'] = authToken;
  env['ANTHROPIC_API_KEY'] = '';
  env['ANTHROPIC_CUSTOM_HEADERS'] = CLAUDE_CODE_SOURCE_HEADER;
  config['env'] = env;
  const pick = pickModel(t, config['model']);
  if (pick.selected) config['model'] = pick.selected;
  if (t.legacy) {
    writeJsonFile(filePath, config);
    return;
  }
  const { previousWritten: unconfirmed = [], ...base } = state;
  const written: ClaudeCodeWritten = {
    baseUrl: baseURL,
    authTokenSha256: sha256Hex(authToken),
    // A refresh with no models left the selection alone, so it stays ours.
    models: pick.modelIds.length > 0 ? [...pick.modelIds] : [...(state.written?.models ?? [])],
  };
  // Recorded before the config changes, old and new together, so disconnect
  // recognizes whichever is on disk if the write (or this record) fails.
  // Earlier failed refreshes stay listed: the config on disk may still be any of them.
  const previousWritten = [...unconfirmed, ...(state.written ? [state.written] : [])];
  writeClaudeCodePatchState(filePath, { ...base, written, ...(previousWritten.length > 0 ? { previousWritten } : {}) });
  writeJsonFile(filePath, config);
  writeClaudeCodePatchState(filePath, { ...base, written });
}

function removeClaudeCodeConfigPatch(patch: ClaudeCodeConfigPatchDef, wslTargetsFile?: string): boolean {
  let changed = removeClaudeCodeSettingsFromFile(expandTilde(patch.configPath), patch);
  if (patch.installProbe === 'claude') {
    changed = removeWslInstalls('claude', wslTargetsFile, (target) => (
      removeClaudeCodeSettingsFromFile(target.configPath, patch, [target.host])
    )) || changed;
  }
  return changed;
}

function restoreSavedValue(target: JsonObject, key: string, saved: ClaudeCodeSavedValue): void {
  if (saved.present) target[key] = saved.value;
  else delete target[key];
}

function removeClaudeCodeSettingsFromFile(
  filePath: string,
  patch: ClaudeCodeConfigPatchDef,
  extraHosts: readonly string[] = [],
): boolean {
  const state = readClaudeCodePatchState(filePath);
  if (!state) return false;
  const config = tryReadConfigPatchFile(filePath);
  if (!config) {
    deleteClaudeCodePatchState(filePath);
    return true;
  }
  backupConfigFile(filePath);

  let changed = false;
  const env = claudeCodeEnv(config, filePath);
  if (env) {
    const managedValues: Record<ClaudeCodeManagedEnvKey, unknown> = {
      ANTHROPIC_BASE_URL: undefined,
      ANTHROPIC_AUTH_TOKEN: patch.providerKey,
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_CUSTOM_HEADERS: CLAUDE_CODE_SOURCE_HEADER,
    };
    const writtenSets = [...(state.written ? [state.written] : []), ...(state.previousWritten ?? [])];
    for (const key of CLAUDE_CODE_MANAGED_ENV_KEYS) {
      const value = env[key];
      let managed: boolean;
      if (key === 'ANTHROPIC_BASE_URL') {
        managed = typeof value === 'string' && (isLoopbackHost(value, extraHosts) || writtenSets.some((entry) => entry.baseUrl === value));
      } else if (key === 'ANTHROPIC_AUTH_TOKEN') {
        managed = value === managedValues[key]
          || (typeof value === 'string' && writtenSets.some((entry) => entry.authTokenSha256 === sha256Hex(value)));
      } else {
        managed = value === managedValues[key];
      }
      if (!managed) continue;
      restoreSavedValue(env, key, state.env[key]);
      changed = true;
    }
    if (!state.envPresent && Object.keys(env).length === 0) delete config['env'];
  }
  const model = config['model'];
  const ourModel = typeof model === 'string'
    && [...(state.written ? [state.written] : []), ...(state.previousWritten ?? [])].some((entry) => entry.models.includes(model));
  if (model === ROUTED_MODEL_ALIAS || ourModel) {
    restoreSavedValue(config, 'model', state.model);
    changed = true;
  }

  if (!state.configExisted && Object.keys(config).length === 0) {
    unlinkSync(filePath);
  } else if (changed) {
    writeJsonFile(filePath, config);
  }
  deleteClaudeCodePatchState(filePath);
  return changed;
}

const T3CODE_SOURCE_HEADER = 'x-antseed-system-proxy-source: t3code';

/**
 * Our provider instance: it carries the Antseed source header every patch
 * writes (gateway, possibly remote, and legacy proxy). Patches from before
 * the header pointed at the loopback proxy with its dummy key, and nothing
 * else; a loopback URL alone is the user's own local server.
 */
function ownsT3CodeInstance(instance: JsonObject): boolean {
  const environment = Array.isArray(instance['environment']) ? instance['environment'] : [];
  const values = new Map<unknown, unknown>(environment.map((variable) => {
    const entry = asObject(variable);
    return [entry['name'], entry['value']];
  }));
  const baseUrl = values.get('ANTHROPIC_BASE_URL');
  return values.get('ANTHROPIC_CUSTOM_HEADERS') === T3CODE_SOURCE_HEADER
    || (isLoopbackHost(typeof baseUrl === 'string' ? baseUrl : undefined) && values.get('ANTHROPIC_API_KEY') === 'antseed');
}

/**
 * Antseed owns only its `<providerKey>` entry in `providerInstances`, which a
 * user may already have defined. The first connect saves that entry (or that
 * there was none) beside the config, so disconnect can put it back; reconnects
 * and model refreshes keep the saved original, unless the user put an entry of
 * their own in place of ours meanwhile, which is saved instead. The copy can
 * hold the user's own environment values, so only the owner may read it.
 */
type T3CodeState = { readonly hadInstance: boolean; readonly instance?: unknown };

function t3CodeStatePath(filePath: string): string {
  return `${filePath}.antseed.state.json`;
}

function readT3CodeState(filePath: string): T3CodeState | null {
  const state = tryReadConfigPatchFile(t3CodeStatePath(filePath));
  if (!state) return null;
  if (state['version'] !== 1 || typeof state['hadInstance'] !== 'boolean') {
    throw new Error(`Invalid Antseed T3 Code restore state at ${t3CodeStatePath(filePath)}`);
  }
  return state['hadInstance'] ? { hadInstance: true, instance: state['instance'] } : { hadInstance: false };
}

function writeT3CodeState(filePath: string, state: T3CodeState): void {
  writePrivateFile(t3CodeStatePath(filePath), `${JSON.stringify({ version: 1, ...state }, null, 2)}\n`);
}

function deleteT3CodeState(filePath: string): void {
  try {
    unlinkSync(t3CodeStatePath(filePath));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

function applyT3CodeConfigPatch(patch: T3CodeConfigPatchDef, t: ResolvedTarget): void {
  const filePath = expandTilde(patch.configPath);
  backupConfigFile(filePath);
  const config = readConfigPatchFile(filePath);
  const providerInstances = asObject(config['providerInstances']);
  const existing = providerInstances[patch.providerKey];
  const ownsExisting = ownsT3CodeInstance(asObject(existing));
  if (existing !== undefined && !ownsExisting) {
    // The user's entry, on a first connect or put in place of ours while
    // connected: save it before writing ours so disconnect gives it back.
    writeT3CodeState(filePath, { hadInstance: true, instance: existing });
  } else if (!readT3CodeState(filePath)) {
    // An entry of ours without a state (from a connect before the state
    // existed, or one whose state was deleted) is not the user's to restore.
    writeT3CodeState(filePath, { hadInstance: false });
  }
  // With no models yet, keep the list we wrote last; a user's own list isn't ours.
  const customModels = t.modelsLoaded
    ? [...t.modelIds]
    : ownsExisting ? savedList(asObject(asObject(existing)['config'])['customModels']) : [];
  // Gateways take the key as a bearer token; the empty ANTHROPIC_API_KEY
  // stops the Claude agent from also sending x-api-key.
  const auth = t.legacy
    ? [{ name: 'ANTHROPIC_API_KEY', value: 'antseed', sensitive: false }]
    : [
      { name: 'ANTHROPIC_AUTH_TOKEN', value: t.apiKey, sensitive: false },
      { name: 'ANTHROPIC_API_KEY', value: '', sensitive: false },
    ];
  providerInstances[patch.providerKey] = {
    driver: 'claudeAgent',
    displayName: patch.providerName,
    environment: [
      { name: 'ANTHROPIC_BASE_URL', value: t.baseUrl(patch.baseURL), sensitive: false },
      ...auth,
      { name: 'ANTHROPIC_CUSTOM_HEADERS', value: T3CODE_SOURCE_HEADER, sensitive: false },
      { name: 'HTTP_PROXY', value: '', sensitive: false },
      { name: 'HTTPS_PROXY', value: '', sensitive: false },
      { name: 'http_proxy', value: '', sensitive: false },
      { name: 'https_proxy', value: '', sensitive: false },
      { name: 'NO_PROXY', value: 'localhost,127.0.0.1,::1', sensitive: false },
      { name: 'no_proxy', value: 'localhost,127.0.0.1,::1', sensitive: false },
      { name: 'NODE_OPTIONS', value: '', sensitive: false },
    ],
    enabled: true,
    config: { customModels },
  };
  config['providerInstances'] = providerInstances;
  writeJsonFile(filePath, config);
}

function removeT3CodeConfigPatch(patch: T3CodeConfigPatchDef): boolean {
  const filePath = expandTilde(patch.configPath);
  const state = readT3CodeState(filePath);
  const config = tryReadConfigPatchFile(filePath);
  const providerInstances = asObject(config?.['providerInstances']);
  const instance = providerInstances[patch.providerKey];
  // The user took ours out while connected: their own entry still comes back.
  const removedByUser = instance === undefined && state?.hadInstance === true;
  // An entry the user put there while connected stays.
  if (!config || (!removedByUser && !ownsT3CodeInstance(asObject(instance)))) {
    deleteT3CodeState(filePath);
    return false;
  }
  if (state?.hadInstance) {
    providerInstances[patch.providerKey] = state.instance;
    config['providerInstances'] = providerInstances;
  } else {
    delete providerInstances[patch.providerKey];
    if (Object.keys(providerInstances).length === 0) delete config['providerInstances'];
  }
  backupConfigFile(filePath);
  writeJsonFile(filePath, config);
  deleteT3CodeState(filePath);
  return true;
}

/** One Claude Desktop install location: the normal-profile config plus the
    third-party profile directory next to it. */
export type ClaudeDesktopPatchTarget = {
  readonly configPath: string;
  readonly thirdPartyDir: string;
};

function claudeDesktopSafeListDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Candidate install locations for Claude Desktop, most likely first. macOS
 * has a single documented location (the profile's own paths). Windows varies
 * by installer: `%APPDATA%\Claude` for the classic installer, the MSIX
 * package's virtualized `LocalCache\Roaming\Claude` for Store/winget
 * installs, plus the `%LOCALAPPDATA%` and "Claude Nest" variants Ollama's
 * integration probes. Apply writes the first candidate that exists; remove
 * unwinds every candidate this patch owns. The third-party profile directory
 * is always the sibling `<root>-3p`, mirroring Claude's own 1p/3p layout.
 */
export function claudeDesktopPatchTargets(
  patch: ClaudeDesktopConfigPatchDef,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  listDir: (dir: string) => string[] = claudeDesktopSafeListDir,
): ClaudeDesktopPatchTarget[] {
  if (platform !== 'win32') {
    return [{ configPath: expandTilde(patch.configPath), thirdPartyDir: expandTilde(patch.thirdPartyDir) }];
  }
  const roaming = env['APPDATA'] || path.join(homedir(), 'AppData', 'Roaming');
  const local = env['LOCALAPPDATA'] || path.join(homedir(), 'AppData', 'Local');
  const packagesDir = path.join(local, 'Packages');
  const msixRoots = listDir(packagesDir)
    .filter((name) => name.startsWith('Claude_'))
    .map((name) => path.join(packagesDir, name, 'LocalCache', 'Roaming', 'Claude'));
  const roots = [
    path.join(roaming, 'Claude'),
    ...msixRoots,
    path.join(local, 'Claude'),
    path.join(roaming, 'Claude Nest'),
    path.join(local, 'Claude Nest'),
  ];
  const seen = new Set<string>();
  const targets: ClaudeDesktopPatchTarget[] = [];
  for (const root of roots) {
    const key = root.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({
      configPath: path.join(root, 'claude_desktop_config.json'),
      thirdPartyDir: `${root}-3p`,
    });
  }
  return targets;
}

type ClaudeDesktopPatchPaths = {
  readonly desktopConfig: string;
  readonly meta: string;
  readonly profile: string;
};

function claudeDesktopPatchPaths(target: ClaudeDesktopPatchTarget): ClaudeDesktopPatchPaths {
  return {
    desktopConfig: path.join(target.thirdPartyDir, 'claude_desktop_config.json'),
    meta: path.join(target.thirdPartyDir, 'configLibrary', '_meta.json'),
    profile: path.join(target.thirdPartyDir, 'configLibrary', `${CLAUDE_DESKTOP_PROFILE_ID}.json`),
  };
}

function claudeDesktopMetaEntries(meta: JsonObject): unknown[] {
  return Array.isArray(meta['entries']) ? meta['entries'] : [];
}

function isOwnClaudeDesktopMetaEntry(entry: unknown): boolean {
  return !!entry && typeof entry === 'object' && !Array.isArray(entry)
    && (entry as JsonObject)['id'] === CLAUDE_DESKTOP_PROFILE_ID;
}

function applyClaudeDesktopConfigPatch(patch: ClaudeDesktopConfigPatchDef, t: ResolvedTarget): void {
  const targets = claudeDesktopPatchTargets(patch);
  const target = targets.find((candidate) => existsSync(path.dirname(candidate.configPath)));
  if (!target) {
    throw new Error(
      'Claude Desktop was not found on this machine — nothing to connect. '
      + `Looked for ${targets.map((candidate) => path.dirname(candidate.configPath)).join(', ')}. `
      + 'Install Claude Desktop (or run it once), then reconnect.',
    );
  }
  const normalConfigPath = target.configPath;
  const gatewayBaseUrl = patch.baseURL.replace('{claudeGatewayPort}', String(CLAUDE_GATEWAY_DEFAULT_PORT));
  const paths = claudeDesktopPatchPaths(target);

  // Claude reads deploymentMode from the normal profile at startup and, when
  // it says '3p', boots against the third-party profile directory instead —
  // the normal profile (login, chats, MCP config) is left as-is.
  backupConfigFile(normalConfigPath);
  const normalConfig = readConfigPatchFile(normalConfigPath);
  normalConfig['deploymentMode'] = '3p';
  writeJsonFile(normalConfigPath, normalConfig);

  const desktopConfig = readConfigPatchFile(paths.desktopConfig);
  desktopConfig['deploymentMode'] = '3p';
  writeJsonFile(paths.desktopConfig, desktopConfig);

  const profile = readConfigPatchFile(paths.profile);
  profile['inferenceProvider'] = 'gateway';
  profile['inferenceGatewayBaseUrl'] = gatewayBaseUrl;
  // Claude talks to the desktop's loopback shim, which forwards to the
  // Antseed gateway; the shim gets the gateway key (the legacy shim ignored
  // credentials and only needed a non-empty value).
  profile['inferenceGatewayApiKey'] = t.apiKey;
  profile['inferenceGatewayAuthScheme'] = 'bearer';
  profile['deploymentDisplayName'] = CLAUDE_DESKTOP_PROFILE_NAME;
  profile['chatTabEnabled'] = true;
  profile['disableDeploymentModeChooser'] = true;
  // Cowork needs unrestricted egress for user-configured plugins/MCP servers.
  profile['coworkEgressAllowedHosts'] = ['*'];
  profile['disableEssentialTelemetry'] = true;
  profile['disableNonessentialTelemetry'] = true;
  // Model discovery comes from the gateway's /v1/models — a pinned list here
  // would shadow it.
  delete profile['inferenceModels'];
  // Claude's published model catalog (fetched from downloads.claude.ai on 3p
  // boots) relabels picker entries by id, so "Antseed Auto" behind
  // claude-fable-5 would show as "Fable 5" and every curated slot as the
  // Claude model whose id it borrows. The gateway's display names are the
  // real labels; keep the catalog off so they win.
  profile['modelCatalogEnabled'] = false;
  writeJsonFile(paths.profile, profile);

  const meta = readConfigPatchFile(paths.meta);
  meta['appliedId'] = CLAUDE_DESKTOP_PROFILE_ID;
  meta['entries'] = [
    ...claudeDesktopMetaEntries(meta).filter((entry) => !isOwnClaudeDesktopMetaEntry(entry)),
    { id: CLAUDE_DESKTOP_PROFILE_ID, name: CLAUDE_DESKTOP_PROFILE_NAME },
  ];
  writeJsonFile(paths.meta, meta);
}

function removeClaudeDesktopConfigPatch(patch: ClaudeDesktopConfigPatchDef): boolean {
  // Every candidate root is checked: the install this patch configured may
  // not be the first candidate anymore (e.g. an MSIX Claude installed since).
  let changed = false;
  for (const target of claudeDesktopPatchTargets(patch)) {
    if (removeClaudeDesktopTarget(target)) changed = true;
  }
  return changed;
}

function removeClaudeDesktopTarget(target: ClaudeDesktopPatchTarget): boolean {
  const paths = claudeDesktopPatchPaths(target);
  const meta = tryReadConfigPatchFile(paths.meta);
  const profile = tryReadConfigPatchFile(paths.profile);
  // Only unwind a third-party setup this patch created: our profile file
  // pointing at a loopback gateway, or the configLibrary applying our entry.
  // An enterprise/MDM-provisioned 3p profile must keep its deployment mode.
  const gatewayUrl = profile && typeof profile['inferenceGatewayBaseUrl'] === 'string'
    ? profile['inferenceGatewayBaseUrl']
    : undefined;
  const ownsProfileFile = profile?.['inferenceProvider'] === 'gateway' && isLoopbackHost(gatewayUrl);
  const ownsSetup = ownsProfileFile
    || meta?.['appliedId'] === CLAUDE_DESKTOP_PROFILE_ID
    || claudeDesktopMetaEntries(meta ?? {}).some(isOwnClaudeDesktopMetaEntry);
  if (!ownsSetup) return false;

  let changed = false;
  for (const configPath of [target.configPath, paths.desktopConfig]) {
    const config = tryReadConfigPatchFile(configPath);
    if (config && config['deploymentMode'] === '3p') {
      config['deploymentMode'] = '1p';
      writeJsonFile(configPath, config);
      changed = true;
    }
  }
  if (meta) {
    let metaChanged = false;
    if (meta['appliedId'] === CLAUDE_DESKTOP_PROFILE_ID) {
      delete meta['appliedId'];
      metaChanged = true;
    }
    const entries = claudeDesktopMetaEntries(meta);
    const filtered = entries.filter((entry) => !isOwnClaudeDesktopMetaEntry(entry));
    if (filtered.length !== entries.length) {
      meta['entries'] = filtered;
      metaChanged = true;
    }
    if (metaChanged) {
      writeJsonFile(paths.meta, meta);
      changed = true;
    }
  }
  if (profile && ownsProfileFile) {
    for (const key of [
      'inferenceProvider',
      'inferenceGatewayBaseUrl',
      'inferenceGatewayApiKey',
      'inferenceGatewayAuthScheme',
      'deploymentDisplayName',
      'coworkEgressAllowedHosts',
      'disableEssentialTelemetry',
      'disableNonessentialTelemetry',
      'inferenceModels',
    ]) {
      delete profile[key];
    }
    profile['disableDeploymentModeChooser'] = false;
    writeJsonFile(paths.profile, profile);
    changed = true;
  }
  return changed;
}

// --- Read-only inspection (used by `antseed apps status`) ---
//
// Mirrors the ownership checks the remove paths use, without writing
// anything: "connected" means the config currently carries the entry
// Antseed would remove on disconnect.

/** Absolute (tilde-expanded) native config paths a patch touches. */
export function configPatchPaths(patch: ConfigPatchDef): string[] {
  if (patch.format === 'claude-desktop') {
    return claudeDesktopPatchTargets(patch).map((target) => target.configPath);
  }
  if (patch.format === 'pi') return [expandTilde(patch.configPath), expandTilde(patch.settingsPath)];
  return [expandTilde(patch.configPath)];
}

function patchInstallProbe(patch: ConfigPatchDef): WslTool | undefined {
  const probe = (patch as { installProbe?: unknown }).installProbe;
  return typeof probe === 'string' && probe in WSL_TOOL_PROBES ? probe as WslTool : undefined;
}

/**
 * Whether the tool looks present on this machine. Install-probed profiles use
 * the same native signals connect uses (config dir, home install locations,
 * binary on PATH) plus WSL targets recorded by an earlier connect — WSL
 * discovery itself is skipped because it would cold-start distros. Other
 * profiles count as installed when their config directory exists.
 */
export function isConfigPatchInstalled(patch: ConfigPatchDef, wslTargetsFile?: string): boolean {
  const probe = patchInstallProbe(patch);
  if (probe) {
    if (nativeToolInstalled(probe, expandTilde(patch.configPath))) return true;
    return wslTargetsFile ? readWslTargetsForTool(wslTargetsFile, probe).length > 0 : false;
  }
  return configPatchPaths(patch).some((filePath) => existsSync(path.dirname(filePath)));
}

/** Whether the tool's config currently carries Antseed's managed entry. */
export function isConfigPatchConnected(patch: ConfigPatchDef, wslTargetsFile?: string): boolean {
  const probe = patchInstallProbe(patch);
  if (probe && wslTargetsFile && readWslTargetsForTool(wslTargetsFile, probe).length > 0) return true;
  try {
    return nativeConfigPatchConnected(patch);
  } catch {
    // An unparseable config cannot be carrying a working Antseed entry.
    return false;
  }
}

function nativeConfigPatchConnected(patch: ConfigPatchDef): boolean {
  if (patch.format === 'claude-desktop') {
    return claudeDesktopPatchTargets(patch).some((target) => {
      const paths = claudeDesktopPatchPaths(target);
      const meta = tryReadConfigPatchFile(paths.meta);
      const profile = tryReadConfigPatchFile(paths.profile);
      const gatewayUrl = typeof profile?.['inferenceGatewayBaseUrl'] === 'string'
        ? profile['inferenceGatewayBaseUrl']
        : undefined;
      return meta?.['appliedId'] === CLAUDE_DESKTOP_PROFILE_ID
        || (profile?.['inferenceProvider'] === 'gateway' && isLoopbackHost(gatewayUrl));
    });
  }
  const filePath = expandTilde(patch.configPath);
  if (patch.format === 'droid') return existsSync(droidPatchStatePath(filePath));
  if (patch.format === 'claude-code') return existsSync(claudeCodePatchStatePath(filePath));
  if (patch.format === 'codex') {
    if (!existsSync(filePath)) return false;
    const lines = readFileSync(filePath, 'utf8').split('\n');
    return lines.some((line) => isCodexProviderTableHeader(line, patch.providerKey))
      || readTomlTopLevelString(lines, 'model_provider') === patch.providerKey;
  }
  if (patch.format === 'goose') {
    if (!existsSync(filePath)) return false;
    const lines = readFileSync(filePath, 'utf8').split('\n');
    if (readYamlTopLevelString(lines, 'GOOSE_PROVIDER') === GOOSE_CUSTOM_PROVIDER) return readGooseCustomProvider(filePath).ours;
    if (readYamlTopLevelString(lines, 'GOOSE_PROVIDER') !== patch.providerKey) return false;
    if (readYamlTopLevelString(lines, 'GOOSE_MODEL') === ROUTED_MODEL_ALIAS) return true;
    const state = readGoosePatchState(filePath);
    return state !== null && readYamlTopLevelString(lines, 'OPENAI_HOST') === state.host;
  }
  if (patch.format === 'hermes') {
    if (!existsSync(filePath)) return false;
    return ownsHermesProvider(readHermesConfigDocument(filePath), patch);
  }
  const config = tryReadConfigPatchFile(filePath);
  if (!config) return false;
  if (patch.format === 'pi' || patch.format === 'crush') {
    return patch.providerKey in asObject(config['providers']);
  }
  if (patch.format === 'zed') {
    return patch.providerName in asObject(asObject(config['language_models'])['openai_compatible']);
  }
  if (patch.format === 't3code') {
    return ownsT3CodeInstance(asObject(asObject(config['providerInstances'])[patch.providerKey]));
  }
  return patch.providerKey in asObject(config['provider']);
}
