import type {Os} from '../../../parts/DownloadButton/useDesktopDownload';

export const PILL = {href: '/blog/funding-the-open-intelligence-network/', lead: "We've raised ", amount: '$5.7M', tail: ', backed by 1confirmation and Spark Capital'};
export const TITLE = {ink: 'The open', muted: 'intelligence network'};

export const GATEWAY_COMMAND = 'curl -fsSL https://antseed.com/install.sh | bash';
/** The skill's static file, served at the site's root. */
export const SKILL_PATH = '/skill.md';
/** What a visitor pastes into their coding agent to set up Antseed from the skill. */
export const SKILL_LINE = `Set me up with Antseed using antseed.com${SKILL_PATH}`;

export type Build = {os: Os; id: string; detail: string};
export const BUILDS: Build[] = [
  {os: 'mac', id: 'mac-arm64', detail: 'Apple Silicon'},
  {os: 'mac', id: 'mac-x64', detail: 'Intel'},
  {os: 'win', id: 'win-x64', detail: 'x64 installer'},
  {os: 'linux', id: 'linux-x64', detail: 'AppImage · x86_64'},
  {os: 'linux', id: 'linux-arm64', detail: 'AppImage · ARM64'},
];
export const OLDER_BUILDS = 'https://github.com/AntSeed/antseed/releases';

export type Figure = {label: string; value: string};

const billions = (n: number) => `${(n / 1e9).toFixed(1)}B`;
// trailing .0 trimmed, so a trillion reads "1T" and grows to "1.2T"
const trillions = (n: number) => `${+(n / 1e12).toFixed(1)}T`;
export const formatFigure = (n: number): string =>
  n >= 1e12 ? trillions(n) : n >= 1e9 ? billions(n) : n.toLocaleString('en-US');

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
