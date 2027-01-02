import {isSkillTag} from './agentPrompt.ts';

/** The GA4 property the server-side event goes to. Set in the Cloudflare Pages project's environment, never in the repo. */
export type Ga4Env = {GA4_MEASUREMENT_ID?: string; GA4_API_SECRET?: string};

/** The GA4 Measurement Protocol call that counts one fetch of the tagged setup skill: `skill_fetch` with `skill_tag`, the step
 *  after `copy_prompt`. An agent runs no page script, so the site's own analytics never see it. `clientId` is random per fetch;
 *  the only thing sent about the agent is its User-Agent header, as `ua`, so the reports can tell agents apart. Null when GA4
 *  isn't configured or the tag isn't one the homepage makes. */
export function skillFetchEvent(
  tag: string,
  env: Ga4Env,
  clientId: string,
  userAgent: string | null,
  sessionId = Math.floor(Date.now() / 1000),
): {url: string; body: string} | null {
  if (!env.GA4_MEASUREMENT_ID || !env.GA4_API_SECRET || !isSkillTag(tag)) return null;
  const query = new URLSearchParams({measurement_id: env.GA4_MEASUREMENT_ID, api_secret: env.GA4_API_SECRET});
  return {
    url: `https://www.google-analytics.com/mp/collect?${query}`,
    // ad_tag, a user property: GA4's Realtime report can't break an event down by a parameter, but it can by a user-scoped
    // dimension, and with a new clientId per fetch, users by ad_tag are fetches per ad. One event name whatever the tag, so a
    // made-up /r/<tag>/ adds a value, never a new event to the property. GA4 keeps user property values to 36 characters;
    // skill_tag keeps the whole tag. GA4 shows Measurement Protocol activity in Realtime only with session_id and
    // engagement_time_msec; the session is new per fetch, like the client, and 1 ms adds no engagement to speak of. ua is the
    // first 100 characters of the User-Agent, GA4's limit for an event parameter value, and left out when there is none.
    body: JSON.stringify({
      client_id: clientId,
      user_properties: {ad_tag: {value: tag.slice(0, 36)}},
      events: [
        {
          name: 'skill_fetch',
          params: {
            skill_tag: tag,
            ...(userAgent ? {ua: userAgent.slice(0, 100)} : {}),
            session_id: sessionId,
            engagement_time_msec: 1,
          },
        },
      ],
    }),
  };
}
