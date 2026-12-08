/**
 * The models a connected app's config lists, and the one it starts on, from
 * its key's `/v1/models`.
 */
import { APP_MODEL_MIN_TRUST, fetchGatewayModelEntries, toGatewayModel, type GatewayModel, type GatewayModelEntry } from '../../gateway/models.js';
import { recommendAppModels, toChatModel, toTrustedChatModels, type ChatModel } from '../../gateway/catalog.js';
import { record } from '../../gateway/response-fields.js';
import { listedModels } from '../../../shared/chat-model-ranking.js';
import type { ConfigPatchModel, ConfigPatchTarget } from '@antseed/connected-apps/config-patch';
import type { GatewayEndpoint } from '../../gateway/service.js';
import { oncePerGatewayKey } from './once-per-key.js';

/**
 * A model as the apps list it: what the gateway reports for it, as the chat
 * reads it (`toChatModel`), so an app is told the same window, reply limit and
 * image input the chat uses for that model.
 */
export type AppModel = GatewayModel & {
  /** The lowest window its sellers announce; unset when none does. */
  contextWindow?: number;
  /** The lowest reply limit its sellers announce; unset when none does. */
  maxOutputTokens?: number;
  /**
   * Whether every seller it may be routed to takes images. Unset when no
   * seller says what it takes: the app keeps image input, as before.
   */
  images?: boolean;
};

/**
 * Whether the gateway or a seller says what the model takes as input: an
 * input list, or the `multimodal` category the chat also reads as images.
 */
function announcesInputs(entry: GatewayModelEntry): boolean {
  if (Array.isArray(record(entry['architecture'])['input_modalities'])) return true;
  const peers = Array.isArray(entry['peers']) ? entry['peers'] : [];
  return peers.some((peer) => Array.isArray(record(record(peer)['capabilities'])['inputs'])
    || (Array.isArray(record(peer)['categories']) && (record(peer)['categories'] as unknown[]).includes('multimodal')));
}

function toAppModel(entry: GatewayModelEntry): AppModel {
  const { contextWindow, maxOutputTokens, supportsImages } = toChatModel(entry);
  return {
    ...toGatewayModel(entry),
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
    ...(announcesInputs(entry) ? { images: supportsImages } : {}),
  };
}

/** Text models for the apps, plus the ones worth defaulting to. */
export type AppModels = {
  models: AppModel[];
  /**
   * Text models the gateway serves that `models` leaves out: an app already
   * on one keeps it (`unlistedModels` in the patch target).
   */
  unlisted: AppModel[];
  /** Best first: works without funds (`compareDefaultModels`), and always one of `models`. */
  recommended: ChatModel[];
  /** False when the list could not be read: apps keep the one written last. True for an empty list the gateway did return. */
  modelsLoaded: boolean;
};

/**
 * The apps' text models: those a trusted seller serves, and while no trusted
 * seller serves a free one, the free ones low-trust sellers serve, so an app
 * without funds still starts on a model that answers (`listedModels`, as the
 * chat picker lists them).
 */
export function appModelsFromEntries(entries: GatewayModelEntry[]): AppModels & { left: number } {
  const chat = toTrustedChatModels(entries);
  const listed = new Set(listedModels(chat).map((model) => model.id));
  const isText = (model: GatewayModel): boolean => model.type === null || model.type === 'text';
  const models = entries
    .filter((entry) => listed.has(entry.id))
    .map(toAppModel)
    .filter(isText);
  const ids = new Set(models.map((model) => model.id));
  return {
    models,
    unlisted: entries.filter((entry) => !listed.has(entry.id)).map(toAppModel).filter(isText),
    recommended: recommendAppModels(chat).filter((model) => ids.has(model.id)),
    modelsLoaded: true,
    left: entries.filter((entry) => !listed.has(entry.id)).length,
  };
}

export type AppModelDeps = {
  fetchEntries: typeof fetchGatewayModelEntries;
  log: (line: string) => void;
};

/**
 * Loads each gateway key's models once for one round of patches. `freshModels`
 * reads past the minute-long cache, which a read under an old routing policy
 * may have filled.
 */
export function appModelsReader(options: { freshModels?: boolean }, deps: AppModelDeps): (endpoint: GatewayEndpoint) => Promise<AppModels> {
  return oncePerGatewayKey(async (endpoint: GatewayEndpoint): Promise<AppModels> => {
    try {
      const entries = await deps.fetchEntries(endpoint, { force: options.freshModels === true });
      const { left, ...models } = appModelsFromEntries(entries);
      if (left > 0) deps.log(`Apps leave out ${left} of ${entries.length} models: no seller at trust ${APP_MODEL_MIN_TRUST} or more serves them`);
      return models;
    } catch (err) {
      deps.log(`Could not load the gateway's models; apps get the address and key only: ${err instanceof Error ? err.message : String(err)}`);
      return { models: [], unlisted: [], recommended: [], modelsLoaded: false };
    }
  });
}

function toPatchModel(model: AppModel): ConfigPatchModel {
  return {
    id: model.id,
    label: model.label,
    ...(model.reasoning ? { reasoning: true } : {}),
    ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
    ...(model.maxOutputTokens ? { maxOutputTokens: model.maxOutputTokens } : {}),
    ...(model.images !== undefined ? { images: model.images } : {}),
  };
}

/** What an app's config is written for: the gateway, its key, and these models. */
export function patchTarget(endpoint: GatewayEndpoint, { models, unlisted, recommended, modelsLoaded }: AppModels): ConfigPatchTarget {
  return {
    origin: endpoint.origin,
    apiKey: endpoint.apiKey,
    models: models.map(toPatchModel),
    // A model the user picked inside the app is kept while the gateway
    // serves it, even one the list leaves out.
    unlistedModels: unlisted.map(toPatchModel),
    // An empty list the gateway returned empties the apps' lists; one it
    // couldn't return leaves them as they were.
    modelsLoaded,
    // An app without a model of its own starts on one that works without funds.
    ...(recommended[0] ? { defaultModel: recommended[0].id } : {}),
  };
}
