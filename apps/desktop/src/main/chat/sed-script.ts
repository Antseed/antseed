// Which sed invocations only read: the options sed may take and a grammar of
// the script commands that only print, so a script that writes (`w`), runs
// (`e`) or reads another file (`r`) never passes.

// sed options that only change how it reads and prints: short flags that may
// be combined (`-nE`), and their long names. `-e`/`--expression` take a script.
const SED_SHORT_FLAGS = 'nErszu';
const SED_LONG_FLAGS = new Set([
  '--quiet', '--silent', '--regexp-extended', '--separate', '--null-data',
  '--zero-terminated', '--unbuffered', '--posix', '--debug', '--sandbox',
]);
// sed commands that only print, delete from the output or move text between
// the pattern and hold spaces. `s` and `y` are parsed on their own; `w`, `W`,
// `e`, `r`, `R` and every other command are not read-only (or not known).
const SED_PRINT_COMMANDS = 'pPdDqQ=lnNgGhHxz';

// The script of a read-only sed: `[addr[,addr]][!]cmd` separated by `;`, with
// `s///` and `y///` flags that never write (`w`) or run (`e`) anything.
function isReadOnlySedScript(script: string): boolean {
  let i = 0;
  let depth = 0;
  // Reads up to and past the closing delimiter of a regex or replacement.
  const skipDelimited = (delim: string): boolean => {
    while (i < script.length) {
      const ch = script[i];
      if (ch === '\\') {
        i += 2;
      } else if (ch === delim) {
        i += 1;
        return true;
      } else {
        i += 1;
      }
    }
    return false;
  };
  const skipDigits = () => {
    while (/[0-9]/.test(script[i] ?? '')) i += 1;
  };
  const skipSpaces = () => {
    while (/\s/.test(script[i] ?? '')) i += 1;
  };
  // An address, if one starts here; false when it is malformed.
  const skipAddress = (): boolean => {
    const ch = script[i] ?? '';
    if (/[0-9]/.test(ch)) {
      skipDigits();
      if (script[i] === '~') {
        i += 1;
        skipDigits();
      }
    } else if (ch === '$') {
      i += 1;
    } else if (ch === '/' || ch === '\\') {
      const delim = ch === '/' ? '/' : script[i + 1] ?? '';
      if (!delim || delim === '\\') return false;
      i += ch === '/' ? 1 : 2;
      if (!skipDelimited(delim)) return false;
      while (/[IM]/.test(script[i] ?? '')) i += 1;
    }
    return true;
  };

  while (i < script.length) {
    skipSpaces();
    if (script[i] === ';') {
      i += 1;
      continue;
    }
    if (i >= script.length) break;
    if (!skipAddress()) return false;
    skipSpaces();
    if (script[i] === ',') {
      i += 1;
      skipSpaces();
      if (script[i] === '+' || script[i] === '~') {
        i += 1;
        skipDigits();
      } else if (!skipAddress()) {
        return false;
      }
    }
    skipSpaces();
    if (script[i] === '!') i += 1;
    skipSpaces();
    const command = script[i] ?? '';
    i += 1;
    if (command === '{') {
      depth += 1;
      continue;
    }
    if (command === '}') {
      depth -= 1;
      if (depth < 0) return false;
    } else if (command === 's' || command === 'y') {
      const delim = script[i] ?? '';
      if (!delim || delim === '\\' || /\s/.test(delim)) return false;
      i += 1;
      if (!skipDelimited(delim) || !skipDelimited(delim)) return false;
      if (command === 's') {
        while (/[gpiImM0-9]/.test(script[i] ?? '')) i += 1;
      }
    } else if (command && SED_PRINT_COMMANDS.includes(command)) {
      if ('qQl'.includes(command)) {
        skipSpaces();
        skipDigits();
      }
    } else {
      return false;
    }
    skipSpaces();
    // A command ends at `;`, `}` or the end of the script.
    if (i < script.length && script[i] !== ';' && script[i] !== '}') return false;
  }
  return depth === 0;
}

/**
 * sed reads when it takes only print options (no `-i`/`--in-place` in any
 * spelling, no `-f` script file) and every script is a read-only script. With
 * no `-e`, the first operand is the script and the rest are input files.
 */
export function isReadOnlySedInvocation(args: string[]): boolean {
  const scripts: string[] = [];
  let firstOperand: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i] ?? '';
    if (word === '--') {
      firstOperand ??= args[i + 1];
      break;
    }
    if (word === '--expression') {
      i += 1;
      const script = args[i];
      if (script === undefined) return false;
      scripts.push(script);
    } else if (word.startsWith('--expression=')) {
      scripts.push(word.slice('--expression='.length));
    } else if (word.startsWith('--')) {
      if (!SED_LONG_FLAGS.has(word)) return false;
    } else if (word.startsWith('-') && word.length > 1) {
      const cluster = word.slice(1);
      const scriptAt = cluster.indexOf('e');
      const flags = scriptAt === -1 ? cluster : cluster.slice(0, scriptAt);
      if (![...flags].every((flag) => SED_SHORT_FLAGS.includes(flag))) return false;
      if (scriptAt !== -1) {
        // The rest of the cluster is the script, or else the next word.
        let script: string | undefined = cluster.slice(scriptAt + 1);
        if (!script) {
          i += 1;
          script = args[i];
        }
        if (script === undefined) return false;
        scripts.push(script);
      }
    } else {
      firstOperand ??= word;
    }
  }
  if (scripts.length === 0) {
    if (firstOperand === undefined) return false;
    scripts.push(firstOperand);
  }
  return scripts.every(isReadOnlySedScript);
}
