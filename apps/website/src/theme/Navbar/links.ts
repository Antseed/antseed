/** The site nav's links: one list for the bar, the phone menu and the docs' mobile sidebar. Internal links end in a slash. */

import {STATS_LINKS} from '@site/src/lib/statsFallback';

/** `fallback`: where the item goes, and what it says, while AntSeedStats is down (src/lib/statsFallback.ts). */
export type NavItem = {label: string; href: string; fallback?: {href: string; label?: string}};
export type ProviderItem = NavItem & {description: string; shortDescription: string};

export const NETWORK: NavItem = {label: 'Network', href: '/network/'};
export const ECOSYSTEM: NavItem = {label: 'Ecosystem', href: '/ecosystem/'};
export const LIVE_PRICES: NavItem = {label: 'Live prices', ...STATS_LINKS.livePrices};
export const DOCS: NavItem = {label: 'Docs', href: '/docs/'};

/** The Providers menu: `description` in the bar's dropdown, `shortDescription` where the phone menu has less room. */
export const PROVIDERS: readonly ProviderItem[] = [
  {
    label: 'Own provider',
    href: '/providers/',
    description: 'Sell your models or AI service at your price',
    shortDescription: 'Your service, your price',
  },
  {
    label: 'Join a Colony',
    href: '/colony/',
    description: 'Share your computer with a pool while you’re away',
    shortDescription: 'Many computers. One provider.',
  },
];

/** Providers' own page: a row of the phone menu, with the two pages above under it. */
export const PROVIDERS_PAGE: NavItem = {label: 'Providers', href: '/providers/'};

/** The phone menu's rows after the providers' pages. */
export const MENU_TAIL: readonly NavItem[] = [ECOSYSTEM, LIVE_PRICES, DOCS];

export const isExternal = (href: string): boolean => /^https?:\/\//.test(href);

/** Doc-like routes keep the nav on screen and carry the docs search. */
export const isDocsRoute = (pathname: string): boolean => /^\/(docs|blog|integrations)(\/|$)/.test(pathname);
