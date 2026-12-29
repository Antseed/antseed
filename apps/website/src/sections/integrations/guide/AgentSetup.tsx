import type {JSX} from 'react';
import {CodeBlock} from '../../../parts/CodeBlock';
import {agentPrompt} from '@site/src/lib/agentPrompt';
import type {Integration} from '../../../integrations/integrations';
import styles from './Guide.module.css';

/** The fastest path, before the manual guide: paste the setup skill into an agent, which runs a free model first. */
export function AgentSetup({integration: i}: {integration: Integration}): JSX.Element {
  const isAgent = i.category === 'coding-agent' || i.category === 'agent-platform';
  const toolSpecific = i.setupSkillMode === 'tool-specific';
  const hasInstall = i.install.length > 0;
  // tools the skill connects by name get named in the prompt; for the rest the skill sets up the gateway and the
  // guide's own configuration section connects the tool, since the skill's generic recipe may not fit it
  const prompt = toolSpecific ? `${agentPrompt(null)} and connect ${i.name}` : agentPrompt(null);
  return (
    <div id="fastest-setup" className={styles.agentSetup}>
      <p className={styles.agentSetupTitle}>Fastest: let your agent set it up</p>
      <p className={styles.para}>
        {isAgent ? `Paste this into ${i.name}` : 'Paste this into your coding agent (Claude Code, Codex, Cursor…)'}. It
        installs an Antseed gateway and shows a free model answering when one is available, before you spend anything.
        {toolSpecific
          ? <> Then it connects {i.name} with its own API key. If it ends without connecting {i.name}, follow the <a href={hasInstall ? '#install' : '#configure'}>steps below</a>.</>
          : hasInstall
            ? <> Then install {i.name} and point it at the gateway with the <a href="#install">steps below</a> (already installed? skip to <a href="#configure">configuration</a>).</>
            : <> Then point {i.name} at it with the <a href="#configure">configuration steps below</a>.</>}
        {' '}No account to create. Prefer to do it all by hand? The steps are below.
      </p>
      <CodeBlock code={prompt} />
    </div>
  );
}
