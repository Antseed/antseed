import { writeSync } from 'node:fs'

const NEEDED_MAJOR = 24

/** What to tell someone on a Node.js older than 24, or null when there is nothing to say. */
export function nodeVersionNotice(run: {
  versions: { node: string; electron?: string }
  argv: string[]
  env: NodeJS.ProcessEnv
}): string | null {
  const { versions, argv, env } = run
  if (Number.parseInt(versions.node, 10) >= NEEDED_MAJOR || argv.includes('--json')) return null
  // The desktop app runs this CLI on Electron's own Node.js, which its user cannot change.
  if (versions.electron || env['ELECTRON_RUN_AS_NODE'] === '1') return null
  // better-sqlite3 is built for one Node.js version, so the CLI must be installed again after the
  // move. npm 12 builds it only when --allow-scripts names it.
  return `Antseed runs on Node.js ${versions.node} here and will need Node.js ${NEEDED_MAJOR}. To move:
 1. Install Node.js ${NEEDED_MAJOR} from https://nodejs.org or with your version manager.
    Then open a new terminal: node --version must print v${NEEDED_MAJOR} or newer before step 2.
 2. Install the CLI again, even if it is up to date:
    npm install -g @antseed/cli@latest --allow-scripts=@antseed/node,better-sqlite3,node-datachannel
 3. Restart your seller, buyer or gateway.
    If it is a background service: first make it start the new Node.js and the new antseed.
    With systemd, also run systemctl daemon-reload before the restart.
    For the gateway's service: run antseed gateway service install again, with the same options.
`
}

// Runs on import, so that index.ts prints this before any other module runs.
const notice = nodeVersionNotice(process)
if (notice) {
  try {
    writeSync(2, notice)
  } catch {
    // never let the notice break a command
  }
}
