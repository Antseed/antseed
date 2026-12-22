import type {JSX} from 'react';
import {Button} from '../../components';
import {AUDIENCE_OFFER, FirstScreen} from '../../parts/FirstScreen';
import {painting} from '../../lib/paintings';
import {STATS_LINKS, useStatsLink} from '../../lib/statsFallback';

/** The first screen: the same API, with no one in the middle. */
export default function Top(): JSX.Element {
  const livePrices = useStatsLink(STATS_LINKS.livePrices);
  return (
    <FirstScreen
      cmp="vs-openrouter/top"
      titleId="vs-title"
      {...AUDIENCE_OFFER}
      eyebrow="OpenRouter alternative"
      title={['A permissionless, peer-to-peer', 'alternative to OpenRouter.']}
      titleSize="long"
      sub="Same OpenAI-compatible API. Any provider can join. Pay per request by card or USDC. No central account, independent providers, open peer-to-peer routing."
      actions={<>
        <Button href="/docs/install/" size="page">Install Antseed&nbsp;→</Button>
        <Button href={livePrices.href} variant="ghost" size="page">Live pricing&nbsp;↗</Button>
      </>}
      painting={{
        ...painting('/site/assets/network/hero', true),
        label: 'Seven small anthills across a meadow, linked by glowing lime trails with no centre.',
      }}
    />
  );
}
