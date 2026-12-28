/** The setup skill the prompt points the agent at. */
export const SKILL_URL = 'https://antseed.com/skill.md';

/** What the homepage and the docs offer to paste into a coding agent: the setup skill, which installs a gateway and runs a free model first.
 *  With a tag, the link is the same skill at /r/<tag>/skill.md (the Pages Function in src/lib/skillFetchFunction.ts, which counts each fetch in GA4),
 *  so fetches of it can be counted per ad. */
export function agentPrompt(tag: string | null): string {
  const url = tag ? `https://antseed.com/r/${tag}/skill.md` : SKILL_URL;
  return `Set up Antseed for me: ${url}`;
}

/** The tag an ad's link carries: `utm_campaign`, then `utm_content` (`?utm_campaign=free&utm_content=pie` is `free-pie`).
 *  Kept to lowercase letters, digits and single dashes, at most 40 characters, so it is one readable path segment.
 *  No campaign, no tag. */
export function skillTag(search: string): string | null {
  const params = new URLSearchParams(search);
  const campaign = clean(params.get('utm_campaign'));
  if (!campaign) return null;
  return [campaign, clean(params.get('utm_content'))].filter(Boolean).join('-').slice(0, 40).replace(/-+$/, '');
}

/** Whether a path segment has the shape `skillTag` makes, so a fetch counts only tags the homepage could have copied. */
export function isSkillTag(value: string): boolean {
  return value.length <= 40 && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(value);
}

function clean(value: string | null): string {
  return (value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}
