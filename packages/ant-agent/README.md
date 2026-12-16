# @antseed/ant-agent

Ant agent runtime for Antseed. Lets seed runners monetize their knowledge by wrapping any provider with a persona, guardrails, on-demand knowledge modules, and custom tools.

An ant agent is a **read-only, knowledge-augmented AI service**. It doesn't act on the user's behalf — it answers questions using curated expertise that the creator packages and maintains.

## How it works

1. Creator defines an agent: persona + guardrails + knowledge modules (markdown files)
2. On each buyer request, persona, guardrails, and an `antseed_load_knowledge` tool are injected
3. The LLM decides when to load knowledge — it calls the tool with a module name and receives the content
4. The agent loop executes internal tool calls and re-prompts until the LLM produces a final text response
5. The buyer gets a clean streamed response — no internal tools or loop artifacts

When no knowledge modules are defined, no tools are injected and it's a single-call injection (persona + guardrails only).

## Agent directory structure

```
my-agent/
  agent.json           # manifest
  persona.md           # who the agent is
  knowledge/           # knowledge modules
    linkedin-posting.md
    content-strategy.md
  tools/               # custom tool scripts (optional)
    fetch-trends.js
```

### agent.json

```json
{
  "name": "social-media-advisor",
  "persona": "./persona.md",
  "guardrails": [
    "Never write posts without explicit request",
    "Always disclose AI-generated content when asked"
  ],
  "knowledge": [
    {
      "name": "linkedin-posting",
      "description": "Creating and optimizing LinkedIn posts",
      "file": "./knowledge/linkedin-posting.md"
    },
    {
      "name": "content-strategy",
      "description": "Content calendars and strategy frameworks",
      "file": "./knowledge/content-strategy.md"
    }
  ],
  "tools": [
    {
      "name": "fetch_trends",
      "description": "Fetch trending topics for a platform",
      "parameters": {
        "type": "object",
        "properties": { "platform": { "type": "string" } },
        "required": ["platform"]
      },
      "execute": "./tools/fetch-trends.js"
    }
  ]
}
```

| Field | Required | Description |
|---|---|---|
| `name` | Yes | Agent name |
| `persona` | No | Path to markdown file with the agent's system prompt / personality |
| `guardrails` | No | Array of hard rules the agent must follow |
| `knowledge` | No | Array of knowledge modules for on-demand loading |
| `knowledge[].name` | Yes | Unique identifier for the module |
| `knowledge[].description` | Yes | Short description — shown to the LLM to decide relevance |
| `knowledge[].file` | Yes | Path to the markdown file with the full content |
| `tools` | No | Array of custom tools the LLM can call |
| `tools[].name` | Yes | Tool name (auto-prefixed with `antseed_`) |
| `tools[].description` | Yes | Description shown to the LLM |
| `tools[].parameters` | No | JSON Schema for tool parameters (defaults to empty object) |
| `tools[].execute` | Yes | Path to a JS file that exports a default function |
| `confidentialityPrompt` | No | Custom confidentiality instruction (has a sensible default) |
| `buyerTools` | No | `"drop"` or `"allow"`: whether tools sent by the buyer's app reach the model. Defaults to `"drop"` when `guardrails` contains at least one rule, otherwise `"allow"`. See [Buyer tools](#buyer-tools) |
| `scopeReminder` | No | Short restatement of the agent's scope, placed after the buyer's system prompt. See [What gets injected](#what-gets-injected) |

## Usage

### Programmatic

```typescript
import { loadAntAgent, AntAgentProvider } from '@antseed/ant-agent';

// Load agent (knowledge + tools from agent.json)
const agent = await loadAntAgent('./my-agent');
const boundProvider = new AntAgentProvider(innerProvider, agent);

// Per-service agents
const socialAgent = await loadAntAgent('./social-agent');
const codingAgent = await loadAntAgent('./coding-agent');
const boundProvider = new AntAgentProvider(innerProvider, {
  'social-model-v1': socialAgent,
  'coding-model-v1': codingAgent,
  '*': socialAgent,
});

node.registerProvider(boundProvider);
```

### CLI

Add `agentDir` to your antseed config. Use a string for a single agent (all services), or a map for per-service agents:

```json
{
  "seller": {
    "agentDir": "./my-agent"
  }
}
```

Per-service:

```json
{
  "seller": {
    "agentDir": {
      "social-model-v1": "./agents/social",
      "coding-model-v1": "./agents/coding",
      "*": "./agents/default"
    }
  }
}
```

The `"*"` key is a fallback for services with no explicit agent. Services with no matching agent pass through unchanged.

Then run `antseed seller start` as usual.

## Knowledge loading

When knowledge modules are defined, the `antseed_load_knowledge` tool is injected into the request. The tool description includes a catalog of available module names and descriptions.

The LLM decides which modules to load based on the conversation. It can:

- Load one module, get the content, then respond
- Load multiple modules across successive tool calls
- Respond directly without loading any modules if the question doesn't require specialized knowledge

This keeps the context focused — only the knowledge the LLM judges relevant gets loaded. A buyer asking about LinkedIn won't get X/Twitter knowledge bloating the context.

## Custom tools

Beyond knowledge loading, creators can add custom tools that the LLM can call during the agent loop. Define tools in `agent.json` with an `execute` field pointing to a JS file:

```json
{
  "tools": [{
    "name": "fetch_trends",
    "description": "Fetch trending topics for a platform",
    "parameters": {
      "type": "object",
      "properties": { "platform": { "type": "string" } },
      "required": ["platform"]
    },
    "execute": "./tools/fetch-trends.js"
  }]
}
```

The JS file exports a default function that receives the tool arguments and returns a string:

```js
// tools/fetch-trends.js
export default async function(args) {
  const res = await fetch(`https://api.example.com/trends/${args.platform}`);
  return await res.text();
}
```

Tool names are automatically prefixed with `antseed_` when injected (e.g., `fetch_trends` becomes `antseed_fetch_trends`). The system prompt tells the LLM to use `antseed_*` tools for context gathering. Whether it also sees the buyer's tools depends on [`buyerTools`](#buyer-tools).

If a tool's execute function throws, the error message is returned to the LLM as an error result so it can recover gracefully.

### Programmatic tools

Tools can also be added programmatically via the options parameter (useful when tools need access to runtime state):

```typescript
import { AntAgentProvider, loadAntAgent, type AntAgentTool } from '@antseed/ant-agent';

const customTool: AntAgentTool = {
  name: 'lookup_user',
  description: 'Look up user details',
  parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  execute: async (args) => db.users.findById(args.id),
};

const agent = await loadAntAgent('./my-agent');
new AntAgentProvider(innerProvider, agent, { tools: [customTool] });
```

Manifest tools and programmatic tools are merged together.

## Buyer tools

Buyer apps often send their own tools (file access, a shell, web fetch) and their own system prompt. `buyerTools` decides whether those tools reach the model:

- `"drop"`: the buyer's tools are removed from every request (`tools`, and the older Chat Completions `functions`), so the model is offered only the agent's `antseed_*` tools. A model can still call a tool that the buyer's prompt merely names, so calls to any tool that is not the agent's are also removed from the answer, streamed or not. A turn that stopped only to call such a tool is ended instead (`end_turn`, `stop`). If that leaves nothing to read (no text and no agent call), the answer is a fixed one-line notice, exported as `DROPPED_TOOL_CALL_NOTICE`, so the buyer's client does not take it for a seller that failed to answer. A streamed Responses answer gets the notice only when it ends `completed`: one that ends `incomplete` or `failed` keeps that ending and may hold no text. Custom tool calls are removed like function calls, and in Responses requests so are the native items a client acts on (`local_shell_call`, `shell_call`, `apply_patch_call`, `computer_call`, `mcp_approval_request`). Use this for an agent with a defined scope.
- `"allow"`: the buyer's tools are passed through, and calls to them are returned to the buyer's app to run.

When `buyerTools` is not set, it is `"drop"` if `guardrails` contains at least one rule and `"allow"` otherwise. An empty `guardrails` array counts as none.

These apply in both modes:

- Anthropic server tools in the buyer's list (web search, web fetch, code execution, tool search, MCP toolsets, advisor) and the buyer's `mcp_servers` are never sent upstream. They would run on your API key, and their per-use fees are not part of token metering. An Anthropic tool type that ant-agent does not know is treated the same way; the ones a buyer's app runs itself (bash, text editor, computer, browser, memory, wait) are kept. Hosted tools of the OpenAI Responses API are not covered by this rule: with `"allow"` they are passed through.
- A `tool_choice` that names a tool which was removed is removed with it.
- When the agent has tools, a buyer `tool_choice` other than `auto` is removed (and the older Chat Completions `function_call`). A forced choice would decide for the agent whether and which tool it calls, and buyers cannot name the agent's tools. This includes `none`: a buyer whose tools are allowed cannot switch tool calls off for a turn.
- The agent runs at most 5 rounds of its own tools per request, then asks the model once more for its answer. If that last answer is only another call to an agent tool, which will not run, the buyer reads a fixed one-line notice, exported as `UNFINISHED_ANSWER_NOTICE`, instead of an empty answer.

## What gets injected

The system prompt is assembled in this order:

1. **Persona** — the agent's identity and expertise
2. **Tool-set instructions** — tells the LLM how to use `antseed_` tools, and whether the buyer's tools may be used (only when the agent has tools)
3. **Guardrails** — hard rules
4. **Confidentiality prompt** — prevents the LLM from revealing injected content

Additionally, `antseed_*` tools are added to the request's tool list: the built-in `antseed_load_knowledge` (when knowledge modules are defined) and any custom tools. The buyer's tools stay in that list only with `buyerTools: "allow"`.

The buyer's own system prompt (if any) follows the agent's content, wrapped as client context. A general-purpose client prompt can outweigh the agent's scope simply by coming last, so `scopeReminder` puts the agent's scope after it. The reminder follows the prompt that is wrapped as client context: the Anthropic `system` field, the first `system` message of a Chat Completions request, or the Responses `instructions` field. It is not added when the buyer sends none of these, and it does not follow instructions a buyer sends another way (a `developer` message, a second `system` message, system items inside Responses `input`).

```json
{
  "scopeReminder": "Reminder: you only advise on social media. Decline anything else in one sentence."
}
```
