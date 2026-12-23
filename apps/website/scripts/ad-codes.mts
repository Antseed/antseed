/**
 * Prints the code of each ad (src/lib/adCode.ts) as CSV, and fails if two ads share one or a line has none. Run it on every ad's link
 * before a launch: with 31^5 codes a clash is rare (about 1 in 5,800 for 100 ads), and renaming one ad's utm_content fixes it.
 *
 *   node scripts/ad-codes.mts gs-example-1 gs-example-2
 *   node scripts/ad-codes.mts < links.txt        # one utm_content or landing link per line
 */
import {readFileSync} from 'node:fs';
import {adCodeFor, adCodeFromSearch} from '../src/lib/adCode.ts';

const args = process.argv.slice(2);
const lines = (args.length ? args : readFileSync(0, 'utf8').split('\n')).map((line) => line.trim()).filter(Boolean);

const owner = new Map<string, string>();
console.log('utm_content,code');
for (const line of lines) {
  const link = line.includes('://') ? new URL(line) : null;
  const name = (link ? link.searchParams.get('utm_content') ?? '' : line).toLowerCase();
  const code = link ? adCodeFromSearch(link.search) : adCodeFor(name);
  if (!code) {
    console.error(`No code: ${line}`);
    process.exitCode = 1;
    continue;
  }
  const other = owner.get(code);
  if (other !== undefined && other !== name) {
    console.error(`Same code ${code}: ${other} and ${name}. Rename one.`);
    process.exitCode = 1;
  }
  if (other === undefined) console.log(`${name},${code}`);
  owner.set(code, name);
}
