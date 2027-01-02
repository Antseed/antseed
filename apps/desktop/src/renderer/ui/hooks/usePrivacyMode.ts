import type { ChatModel, GatewayPrivacyMode } from '../../types/bridge';
import { useCachedResource } from '../../modules/app/cached-resource';
import { privacyResource } from '../../modules/app/vpr-resources';
import { catalogIsStale } from '../../modules/chat/models';
import { useUiSelector } from './useUiSelector';

/** The privacy mode on screen; Anonymous until the gateway has said. */
export function usePrivacyMode(): GatewayPrivacyMode {
  return useCachedResource(privacyResource).data?.mode ?? 'anonymous';
}

/** Whether the model list is still the one read under another mode (see `catalogIsStale`). */
export function useCatalogStale(): boolean {
  const shownMode = useCachedResource(privacyResource).data?.mode;
  return useUiSelector((state) => catalogIsStale(state.chatModelsPrivacyMode, shownMode));
}

/** Sealed or Private: only sellers with a checked TEE answer, and the app wears its night palette. */
export function useTeeMode(): boolean {
  return usePrivacyMode() !== 'anonymous';
}

/**
 * The models the pickers list: under Sealed or Private, only those some seller
 * offers at that level (a Private seller also counts for Sealed). Routers stay:
 * the gateway lists only those the key's policy allows, TEE level included.
 */
export function modelsForPrivacy(models: ChatModel[], mode: GatewayPrivacyMode): ChatModel[] {
  if (mode === 'anonymous') return models;
  return models.filter((model) => model.router || (mode === 'private' ? model.teeHasPrivate === true : model.tee));
}
