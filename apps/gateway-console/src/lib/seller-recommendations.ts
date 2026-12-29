import type { SellerRecommendation } from '../api/types'
import { loadStored, saveStored } from './stored'

export type RecommendationGroup = SellerRecommendation['group']

/** The groups in the order the panel shows them. */
export const GROUP_LABELS: Record<RecommendationGroup, string> = { fix: 'Fix now', new: 'New features', improve: 'Improve', ok: 'Working well' }
export const RECOMMENDATION_GROUPS = Object.keys(GROUP_LABELS) as RecommendationGroup[]

/** How many show before "See all". */
export const PREVIEW_COUNT = 3
/** How many model names an item lists before "and N more". */
const MAX_MODELS = 12

/** Suggestions can be hidden; a problem to fix and a passed check cannot. */
export const canHide = (item: SellerRecommendation) => item.group === 'new' || item.group === 'improve'

/**
 * The items split for the panel: `actions` (everything to do that is not
 * hidden, most urgent first), `passed` checks, and how many of the hidden ids
 * still apply.
 */
export function recommendationView(items: readonly SellerRecommendation[], hidden: readonly string[]) {
  const isHidden = (item: SellerRecommendation) => canHide(item) && hidden.includes(item.id)
  return {
    actions: items.filter((item) => item.group !== 'ok' && !isHidden(item)),
    passed: items.filter((item) => item.group === 'ok'),
    hiddenCount: items.filter(isHidden).length,
  }
}

/** "glm-5.3, kimi-k3 and 4 more". */
export function modelList(models: readonly string[]): string {
  const more = models.length - MAX_MODELS
  return more > 0 ? `${models.slice(0, MAX_MODELS).join(', ')} and ${more} more` : models.join(', ')
}

const HIDDEN_KEY = 'antseed-console-seller-recommendations-hidden'

export function readHidden(): string[] {
  const stored = loadStored<unknown>(HIDDEN_KEY, [])
  return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : []
}

export const saveHidden = (ids: readonly string[]) => saveStored(HIDDEN_KEY, ids)
