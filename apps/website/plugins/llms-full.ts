/**
 * Writes /llms-full.txt into the build: every docs page as plain markdown, in one file, for AI agents and coding tools
 * that want the whole documentation in one read (llmstxt.org's companion to /llms.txt). Built from docs/ on every
 * build, so it never goes stale.
 */

import path from 'node:path';
import fs from 'node:fs/promises';
import type {Plugin} from '@docusaurus/types';

const SKIP_DIRS = new Set(['archive']);

type Doc = {url: string; title: string; description: string; body: string; order: string};

async function readDoc(file: string, rel: string, siteUrl: string): Promise<Doc> {
  const text = await fs.readFile(file, 'utf8');
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  const front = m ? m[1] : '';
  let body = m ? text.slice(m[0].length) : text;
  const field = (name: string) => (front.match(new RegExp(`^${name}:\\s*(.*)$`, 'm'))?.[1] ?? '').trim().replace(/^["']|["']$/g, '');
  const title = field('title');
  const slug = field('slug') || `/${rel.replace(/\.mdx?$/, '').replace(/\/index$/, '')}`;
  // MDX only (the FAQ): drop the JSX the markdown reader cannot use, keep the prose.
  if (file.endsWith('.mdx')) {
    body = body.replace(/^import .*$/gm, '').replace(/^export const [\s\S]*?\n\};?\n/gm, '').replace(/<Head>[\s\S]*?<\/Head>/g, '');
  }
  // The page's own H1 repeats the title just printed above it; drop it.
  body = body.trim().replace(/^# .*\n/, '').trim();
  return {url: `${siteUrl.replace(/\/$/, '')}/docs${slug === '/' ? '' : slug}/`, title, description: field('description'), body, order: rel};
}

export default function llmsFullPlugin(context: {siteDir: string; siteConfig: {url: string}}): Plugin {
  return {
    name: 'llms-full',
    async postBuild({outDir}) {
      const docsDir = path.join(context.siteDir, 'docs');
      const files: string[] = [];
      const walk = async (dir: string) => {
        for (const entry of await fs.readdir(dir, {withFileTypes: true})) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (!SKIP_DIRS.has(entry.name)) await walk(full);
          } else if (/\.mdx?$/.test(entry.name)) files.push(full);
        }
      };
      await walk(docsDir);
      const docs = await Promise.all(files.map((f) => readDoc(f, path.relative(docsDir, f).split(path.sep).join('/'), context.siteConfig.url)));
      docs.sort((a, b) => a.order.localeCompare(b.order));
      const out: string[] = [
        '# Antseed documentation, full text',
        '',
        '> Every page of the Antseed documentation in one file. The index of links is at https://antseed.com/llms.txt.',
        '',
        'Antseed is the open intelligence network. Anyone can provide AI directly to buyers. Providers compete for every request, and you choose who serves you.',
        '',
      ];
      for (const d of docs) {
        out.push(`\n---\n\n# ${d.title || d.order}\n`);
        out.push(`Source: ${d.url}\n`);
        if (d.description) out.push(`\n_${d.description}_\n`);
        out.push(`\n${d.body}\n`);
      }
      await fs.writeFile(path.join(outDir, 'llms-full.txt'), out.join('\n'), 'utf8');
    },
  };
}
