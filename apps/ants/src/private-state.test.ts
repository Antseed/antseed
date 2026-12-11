import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { oneAtATime, privateJsonFile, updatePrivateJson, writePrivateJsonSync } from './private-state.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('oneAtATime', () => {
  it('lands overlapping writes in call order, though the first is the slowest', async () => {
    const landed: string[] = [];
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const write = oneAtATime(async (value: string) => {
      if (value === 'older') await firstHeld;
      landed.push(value);
    });
    const older = write('older');
    const newer = write('newer');
    releaseFirst();
    await Promise.all([older, newer]);
    expect(landed).toEqual(['older', 'newer']);
  });

  it('fails only the write that failed', async () => {
    const write = oneAtATime(async (value: string) => { if (value === 'bad') throw new Error('disk full'); });
    await expect(write('bad')).rejects.toThrow('disk full');
    await expect(write('good')).resolves.toBeUndefined();
  });
});

describe('private JSON state files', () => {
  it('keeps the last of overlapping saves, readable only by this user', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'ants-private-state-'));
    directories.push(directory);
    const file = path.join(directory, 'nested', 'pools.json');
    const save = privateJsonFile<string[]>(file);
    await Promise.all([save(['a', 'b']), save(['b']), save([])]);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual([]);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    writePrivateJsonSync(file, ['c']);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(['c']);
  });

  it('applies every caller\'s overlapping change to what is on disk, and leaves a file it cannot parse alone', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'ants-private-state-'));
    directories.push(directory);
    const file = path.join(directory, 'pools.json');
    const add = (entry: string) => updatePrivateJson(file, (saved) => [...(Array.isArray(saved) ? saved : []), entry]);
    // Separate callers (two dashboards), each with nothing but the file in common.
    await Promise.all([add('a'), add('b'), updatePrivateJson(path.join(directory, '.', 'pools.json'), (saved) => [...(saved as string[] ?? []), 'c'])]);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(['a', 'b', 'c']);
    await writeFile(file, '{ not json');
    await expect(add('d')).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe('{ not json');
  });
});
