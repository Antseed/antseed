import type {JSX} from 'react';
import {AUDIENCE_OFFER, FirstScreen} from '../../parts/FirstScreen';
import {CommandChip} from '../../parts/CommandChip';
import {agentPrompt} from '@site/src/lib/agentPrompt';

/** The first screen: keep your coding app, lose the limits. */
export default function Top(): JSX.Element {
  return (
    <FirstScreen
      cmp="coding/top"
      titleId="coding-title"
      {...AUDIENCE_OFFER}
      eyebrow="For coding apps"
      title={['Coding,', 'without the usage limits.']}
      sub="Keep Claude Code, Codex, or OpenCode. Point it at your local endpoint and pay a fraction of the plan price, with no hourly, weekly, or monthly limits."
      actions={<CommandChip command={agentPrompt(null)} shell={false} />}
      note="Paste this into your coding app on your Mac or Linux computer (on Windows, inside WSL) and it sets Antseed up for you. Free models to start, no account."
      painting={{
        day: '/site/assets/colony/join-day.webp',
        night: '/site/assets/colony/join-night-2.webp',
        focus: '30% 50%',
        label: 'Ants sit in a row at laptops on a bench in a meadow while another carries in one more.',
      }}
    />
  );
}
