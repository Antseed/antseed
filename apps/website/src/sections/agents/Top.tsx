import type {JSX} from 'react';
import {AUDIENCE_OFFER, FirstScreen} from '../../parts/FirstScreen';
import {CommandChip} from '../../parts/CommandChip';
import {agentPrompt} from '@site/src/lib/agentPrompt';

/** The first screen: give your agent the skill. */
export default function Top(): JSX.Element {
  return (
    <FirstScreen
      cmp="agents/top"
      titleId="agents-title"
      {...AUDIENCE_OFFER}
      fluidPhoneTitle
      eyebrow="For agents"
      title={['Run agents freely,', 'for way less.']}
      sub="Hermes, OpenClaw, Codex, OpenCode, or your own. Your agent installs Antseed itself from one skill and runs on the open market."
      actions={<CommandChip command={agentPrompt(null)} shell={false} />}
      note="Paste this into your agent. Free models to start, no account, no API key."
      painting={{
        day: '/site/assets/colony/many-day.webp',
        night: '/site/assets/colony/many-night.webp',
        focus: '62% 50%',
        label: 'Ants tend rows of small computers linked by cables across a meadow.',
      }}
    />
  );
}
