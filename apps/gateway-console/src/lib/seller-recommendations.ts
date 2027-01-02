import type { SellerRecommendation } from '../api/types'

export type RecommendationGroup = SellerRecommendation['group']

/** The groups in the order the panel shows them. */
export const GROUP_LABELS: Record<RecommendationGroup, string> = { fix: 'Fix now', new: 'New features', improve: 'Improve' }
export const RECOMMENDATION_GROUPS = Object.keys(GROUP_LABELS) as RecommendationGroup[]

/** How many show before "See all". */
export const PREVIEW_COUNT = 3
/** How many model names an item lists before "and N more". */
const MAX_MODELS = 12

/** "glm-5.3, kimi-k3 and 4 more". */
export function modelList(models: readonly string[]): string {
  const more = models.length - MAX_MODELS
  return more > 0 ? `${models.slice(0, MAX_MODELS).join(', ')} and ${more} more` : models.join(', ')
}
