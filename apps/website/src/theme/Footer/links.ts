import {STATS_LINKS} from '@site/src/lib/statsFallback';

/** `fallback`: where the link goes, and what it says, while AntSeedStats is down (src/lib/statsFallback.ts). */
export type FooterLink = {label: string; to: string; external?: boolean; fallback?: {to: string; label?: string}};
export type FooterColumn = {title: string; links: readonly FooterLink[]};

export const FOOTER_COLUMNS: readonly FooterColumn[] = [
  {title: 'Product', links: [
    {label: 'Antseed Desktop', to: '/docs/desktop/'},
    {label: 'Gateway', to: '/docs/gateway/'},
    {label: 'Live prices\u00a0↗', to: STATS_LINKS.livePrices.href, external: true, fallback: {to: STATS_LINKS.livePrices.fallback.href}},
    {label: 'Integrations', to: '/integrations/'},
    {label: 'Ecosystem', to: '/ecosystem/'},
  ]},
  {title: 'Network', links: [
    {label: 'How it works', to: '/network/'},
    {label: 'Become a Provider', to: '/providers/'},
    {label: 'Colony', to: '/colony/'},
    {label: '$ANTS', to: '/ants/'},
    {label: 'vs OpenRouter', to: '/vs/openrouter/'},
    {label: 'AntSeedStats\u00a0↗', to: STATS_LINKS.home.href, external: true, fallback: {to: STATS_LINKS.home.fallback.href, label: `${STATS_LINKS.home.fallback.label}\u00a0↗`}},
    {label: 'AIPs\u00a0↗', to: 'https://aips.antseed.com', external: true},
  ]},
  {title: 'Resources', links: [
    {label: 'Blog', to: '/blog/'},
    {label: 'Brand', to: '/brand/'},
    {label: 'Docs', to: '/docs/'},
    {label: 'GitHub\u00a0↗', to: 'https://github.com/antseed', external: true},
  ]},
  {title: 'Legal', links: [
    {label: 'Terms of Service', to: '/terms-of-service/'},
    {label: 'Privacy Policy', to: '/privacy-policy/'},
  ]},
];
