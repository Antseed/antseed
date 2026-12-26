import type {JSX} from 'react';
import {CodeBlock} from '../../../parts/CodeBlock';
import {AGENT_PROMPT} from '../../home/hero/data';
import type {Integration} from '../../../integrations/integrations';
import styles from './Guide.module.css';

/** The fastest path, before the manual guide: paste the setup skill into an agent, which runs a free model first. */
export function AgentSetup({integration: i}: {integration: Integration}): JSX.Element {
  const isAgent = i.category === 'coding-agent' || i.category === 'agent-platform';
  // the tools the skill's Step 6 knows by name; any other OpenAI-compatible client it sets up as "any"
  const named = ['claude-code', 'codex', 'opencode', 'hermes', 'openclaw', 'curl'].includes(i.slug);
  // name the tool in the copied prompt, so an agent opened from this page knows what to connect
  const prompt = `${AGENT_PROMPT} and connect ${named ? i.name : `${i.name} to it as an OpenAI-compatible client`}`;
  return (
    <div id="fastest-setup" className={styles.agentSetup}>
      <p className={styles.agentSetupTitle}>Fastest: let your agent set it up</p>
      <p className={styles.para}>
        {isAgent ? `Paste this into ${i.name}` : 'Paste this into your coding agent (Claude Code, Codex, Cursor…)'}. It
        installs an Antseed gateway, shows a free model answering when one is available, before you spend anything, then
        {named ? ` connects ${i.name}` : ' gives you an OpenAI-compatible endpoint for it'} with its own API key. No account to create. Prefer to do it by hand? The steps are below.
      </p>
      <CodeBlock code={prompt} />
    </div>
  );
}
