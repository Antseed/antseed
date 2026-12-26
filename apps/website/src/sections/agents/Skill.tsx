import type {JSX} from 'react';
import {Section, SectionHead} from '../../components';
import {Point, PointsRow} from '../../parts/PointsRow';
import {CommandChip, JOIN_BUYER_SKILL_COMMAND} from '../../parts/CommandChip';
import {CodeBlock} from '../../parts/CodeBlock';
import {AGENT_PROMPT} from '../home/hero/data';
import styles from './Skill.module.css';

/** The order skills/join-buyer/SKILL.md (served at /skill.md) follows: install, a free answer, the handover, funds last. */
const STEPS = [
  {title: 'Install', text: 'Installs the Antseed CLI and starts your own gateway. No browser, no account.'},
  {title: 'Try it free', text: 'A free model answers in your chat first, at a cost of $0.00.'},
  {title: 'Connect', text: 'Hands you a base URL, an API key and a model, and sets up the tools you use.'},
  {title: 'Fund', text: 'To use all models, add funds by card or USDC on Base. Only when you choose to.'},
] as const;

/** What the skill does: its four steps in a row, the line to paste into an agent (the home hero's), and the command that installs it. */
export default function Skill(): JSX.Element {
  return (
    <Section cmp="agents/skill" id="skill" labelledBy="skill-title" railClassName={styles.rail}>
      <SectionHead
        id="skill-title"
        title="What the skill does."
        sub="One file your agent reads. Paste the line below into Claude Code, Codex or any agent. It handles the setup and tells you when it needs you."
        padX
        className={styles.head}
      />
      <PointsRow rise className={styles.steps}>
        {STEPS.map((s, i) => (
          <Point key={s.title} className={styles.step}>
            <span className={styles.number}>{i + 1}</span>
            <h3 className={styles.name}>{s.title}</h3>
            <p className={styles.text}>{s.text}</p>
          </Point>
        ))}
      </PointsRow>
      <div className={styles.command} data-rv="">
        <CodeBlock code={AGENT_PROMPT} label="Paste into your agent" className={styles.prompt} />
        <CommandChip command={JOIN_BUYER_SKILL_COMMAND} />
      </div>
    </Section>
  );
}
