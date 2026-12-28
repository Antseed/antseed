import {isSkillTag} from '../sections/home/hero/install/agentPrompt.ts';

/** The GA4 property the server-side event goes to. Set in the Cloudflare Pages project's environment, never in the repo. */
export type Ga4Env = {GA4_MEASUREMENT_ID?: string; GA4_API_SECRET?: string};

/** The GA4 Measurement Protocol call that counts one fetch of the tagged setup skill: `skill_fetch` with `skill_tag`, the step
 *  after `copy_prompt`. An agent runs no page script, so the site's own analytics never see it. `clientId` is random per fetch:
 *  nothing about the agent is sent. Null when GA4 isn't configured or the tag isn't one the homepage makes. */
export function skillFetchEvent(tag: string, env: Ga4Env, clientId: string): {url: string; body: string} | null {
  if (!env.GA4_MEASUREMENT_ID || !env.GA4_API_SECRET || !isSkillTag(tag)) return null;
  const query = new URLSearchParams({measurement_id: env.GA4_MEASUREMENT_ID, api_secret: env.GA4_API_SECRET});
  return {
    url: `https://www.google-analytics.com/mp/collect?${query}`,
    body: JSON.stringify({client_id: clientId, events: [{name: 'skill_fetch', params: {skill_tag: tag}}, {name: liveEventName(tag), params: {skill_tag: tag}}]}),
  };
}

/** The same fetch under an event name that carries the tag (`sf_free_pie`). GA4's Realtime report can't break an event down by
 *  a custom parameter, only by event name, so this is what lets ads be compared within minutes instead of the next day.
 *  Event names allow letters, digits and underscores, at most 40 characters. */
export function liveEventName(tag: string): string {
  return `sf_${tag.replace(/-/g, '_')}`.slice(0, 40);
}
