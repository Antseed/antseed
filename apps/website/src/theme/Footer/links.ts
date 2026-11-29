export type FooterLink = {label: string; to: string; external?: boolean};
export type FooterColumn = {title: string; links: readonly FooterLink[]};

export const FOOTER_COLUMNS: readonly FooterColumn[] = [
  {title: 'Product', links: [
    {label: 'Antseed Desktop', to: '/docs/desktop/'},
    {label: 'Gateway', to: '/docs/gateway/'},
    {label: 'Live prices\u00a0↗', to: 'https://antseedstats.com/network', external: true},
    {label: 'Integrations', to: '/integrations/'},
    {label: 'Ecosystem', to: '/ecosystem/'},
  ]},
  {title: 'Network', links: [
    {label: 'How it works', to: '/network/'},
    {label: 'Become a Provider', to: '/providers/'},
    {label: 'Colony', to: '/colony/'},
    {label: '$ANTS', to: '/ants/'},
    {label: 'vs OpenRouter', to: '/vs/openrouter/'},
    {label: 'AntSeedStats\u00a0↗', to: 'https://antseedstats.com', external: true},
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
