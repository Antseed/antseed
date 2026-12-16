import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadAntAgent } from './loader.js';

describe('loadAntAgent — buyerTools and scopeReminder', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ant-agent-loader-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function load(manifest: Record<string, unknown>) {
    await writeFile(join(dir, 'agent.json'), JSON.stringify({ name: 'test-agent', ...manifest }));
    return loadAntAgent(dir);
  }

  it('reads both fields from agent.json', async () => {
    const agent = await load({ buyerTools: 'allow', scopeReminder: '  Only answer questions about receipts.\n' });
    expect(agent.buyerTools).toBe('allow');
    expect(agent.scopeReminder).toBe('Only answer questions about receipts.');
  });

  it('leaves both unset when agent.json has neither', async () => {
    const agent = await load({ guardrails: ['Stay on topic'] });
    expect(agent).not.toHaveProperty('buyerTools');
    expect(agent).not.toHaveProperty('scopeReminder');
  });

  it('treats a blank scopeReminder as unset', async () => {
    expect(await load({ scopeReminder: '   ' })).not.toHaveProperty('scopeReminder');
  });

  it('rejects a buyerTools value other than "allow" or "drop"', async () => {
    await expect(load({ buyerTools: 'deny' })).rejects.toThrow('"buyerTools" must be "allow" or "drop"');
    await expect(load({ buyerTools: true })).rejects.toThrow('"buyerTools" must be "allow" or "drop"');
  });

  it('rejects a scopeReminder that is not a string', async () => {
    await expect(load({ scopeReminder: ['a', 'b'] })).rejects.toThrow('"scopeReminder" must be a string');
  });
});
