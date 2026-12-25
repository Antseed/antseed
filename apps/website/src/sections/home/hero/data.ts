export const PILL = {href: '/blog/funding-the-open-intelligence-network/', lead: "We've raised ", amount: '$5.7M', tail: ', backed by 1confirmation and Spark Capital'};
export const TITLE = {ink: 'The largest AI provider', muted: 'will be all of us'};

/** What the hero copies for the user's coding agent: the setup skill, which installs a gateway and runs a free model first. */
const AGENT_PROMPT = 'Set up Antseed for me: https://antseed.com/skill.md';
/** The prompt for this visit: after a paid ad its link carries the ad's code (src/lib/adCode.ts), which apps/skill-opens counts. */
export const agentPrompt = (adCode: string | null): string => (adCode ? `${AGENT_PROMPT}?r=${adCode}` : AGENT_PROMPT);

export type Figure = {label: string; value: string};

const billions = (n: number) => `${(n / 1e9).toFixed(1)}B`;
// trailing .0 trimmed, so a trillion reads "1T" and grows to "1.2T"
const trillions = (n: number) => `${+(n / 1e12).toFixed(1)}T`;
export const formatFigure = (n: number): string =>
  n >= 1e12 ? trillions(n) : n >= 1e9 ? billions(n) : n.toLocaleString('en-US');

/** Dollars, rounded down to a tenth of the unit: 1_234_567 → "$1.2M", 412_380 → "$412.3K"; under a thousand, whole dollars. */
export function formatUsd(n: number): string {
  if (n >= 1e6) return `$${(Math.floor(n / 1e5) / 10).toFixed(1)}M`;
  if (n >= 1e3) return `$${(Math.floor(n / 1e2) / 10).toFixed(1)}K`;
  return `$${Math.floor(n).toLocaleString('en-US')}`;
}

export const ASSETS = {
  poster: '/site/assets/hero/meadow-day.webp',
  night: '/site/assets/hero/meadow-night.webp',
  /** Centre cuts of the two stills for phones (PHONE_PAINTINGS), the part their tall card shows, at less than half the bytes. */
  posterPhone: '/site/assets/hero/meadow-day-phone.webp',
  nightPhone: '/site/assets/hero/meadow-night-phone.webp',
  nightLoop: '/site/assets/hero/meadow-night-loop.mp4',
  dayLoop: '/site/assets/hero/meadow-day-loop',
  seedDay: '/site/assets/hero/seed-day.webp',
  seedNight: '/site/assets/hero/seed-night.webp',
  chevron: '/site/assets/hero/chevron-right.svg',
  copy: '/site/assets/hero/copy.svg',
};
