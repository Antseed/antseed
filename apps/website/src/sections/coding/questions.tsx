import type {FaqItem} from '../../parts/Faq';
import {agentPrompt} from '@site/src/lib/agentPrompt';

/** Grounded in the integration guides, the docs FAQ and the Claude Code pricing post. */
export const QUESTIONS: readonly FaqItem[] = [
  {
    question: 'How do I set up Antseed for my coding app?',
    answer: <>Paste <code>{agentPrompt(null)}</code> into Claude Code, Codex, OpenCode or another coding agent running on a macOS or Linux computer (on Windows, inside WSL) or a server that stays on. It installs the Antseed gateway there, shows a free model answering when one is available, and connects your tool. No account to create. In a temporary cloud session the gateway would be deleted with the chat, so the agent installs nothing and tells you to paste the same line on your computer. <a href="/integrations/">Setup guide for each tool →</a></>,
  },
  {
    question: 'Do I have to cancel my Claude or ChatGPT plan?',
    answer: 'No. Keep it if it earns its price. When the plan’s window runs out, launch the same tool through Antseed and keep working, then switch back whenever you like. Nothing about your projects or settings changes between the two.',
  },
  {
    question: 'Is it the same model I get on the plan?',
    answer: <>The live board lists what providers serve, including frontier models, each at the provider’s own price. Responses are signed by the provider, and providers are checked against the model’s fingerprint; those who serve something else lose reputation and stop getting routed. <a href="/docs/verify-tee/">How verification works →</a></>,
  },
  {
    question: 'Does Cursor work?',
    answer: <>Yes, through a public endpoint. Some Cursor requests come from Cursor&apos;s own servers, which cannot reach your <code>localhost</code>, so publish an authenticated HTTPS endpoint with <code>antseed tunnel start</code>, then in Cursor&apos;s model settings paste the Antseed key as the OpenAI API key and the endpoint as the OpenAI base URL. <a href="/docs/tunnels/#use-it-with-cursor">Cursor setup →</a></>,
  },
  {
    question: 'How do I pick which model my tool uses?',
    answer: <>Leave it on auto and every request goes to a verified provider at the best available price for the model your tool asks for. To pin a model for one run, pass <code>--model &lt;id&gt;</code> to the wrapper, using an id from <code>curl http://localhost:8377/v1/models</code>. To pin a specific provider, use <code>&lt;peerId&gt;@&lt;model&gt;</code>. <a href="/docs/faq/">More questions in the FAQ →</a></>,
  },
];
