import { type Static, Type } from '@sinclair/typebox';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { LOCALHOST } from '../constants.js';
import type { ToolDefinition } from '@mariozechner/pi-coding-agent';

type SendToRenderer = (channel: string, payload: unknown) => void;

function sendBrowserPreviewOpen(sendToRenderer: SendToRenderer | undefined, url: string): void {
  if (!sendToRenderer) {
    return;
  }
  try {
    sendToRenderer('browser-preview:open', { url });
  } catch {
    // Renderer notifications are best-effort; do not fail the tool call.
  }
}

const BrowserPreviewParams = Type.Object({
  url: Type.String({
    description: 'The URL to open in the browser preview panel (e.g. http://localhost:3000).',
  }),
});

export function createBrowserPreviewTool(sendToRenderer?: SendToRenderer): ToolDefinition {
  return {
    name: 'open_browser_preview',
    label: 'Browser Preview',
    description:
      'Open a URL in the in-app browser preview panel. Call this tool after starting a dev ' +
      'server with start_dev_server, when making visible UI changes, or when the user ' +
      'asks to preview their work.',
    parameters: BrowserPreviewParams,
    async execute(_toolCallId, params) {
      const { url } = params as Static<typeof BrowserPreviewParams>;
      try {
        new URL(url);
      } catch {
        return {
          content: [{ type: 'text', text: `Invalid URL: ${url}` }],
          details: { url, error: 'invalid URL' },
          isError: true,
        };
      }

      sendBrowserPreviewOpen(sendToRenderer, url);
      return {
        content: [{ type: 'text', text: `Opened ${url} in the preview panel.` }],
        details: { url },
      };
    },
  };
}
const StartDevServerParams = Type.Object({
  command: Type.String({
    description:
      'The shell command to start the dev server, e.g. "pnpm run dev", "npm run dev", "npx vite", "docusaurus start".',
  }),
  cwd: Type.String({
    description: 'Absolute path to the project directory where the command should run.',
  }),
  port: Type.Optional(
    Type.Number({
      description:
        'Expected port the server will listen on. If omitted, the tool scans the output for a URL.',
    }),
  ),
});

interface DevServer {
  pid: number;
  /** Aborted when a new start in the folder begins to stop this server. */
  replaced: AbortController;
  /** The stop under way. Every start in the folder waits for it. */
  stopping?: Promise<boolean>;
}

/** The dev server running in each folder, so a new start there replaces it. */
const runningDevServers = new Map<string, DevServer>();

function getDevServerShell(command: string): { file: string; args: string[] } {
  if (process.platform === 'win32') {
    const comspec = process.env['ComSpec']?.trim() || 'cmd.exe';
    return {
      file: comspec,
      args: ['/d', '/s', '/c', command],
    };
  }

  const userShell = process.env['SHELL']?.trim() || '/bin/bash';
  return {
    file: userShell,
    args: ['-lc', command],
  };
}

function killDetachedDevServer(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void {
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.unref();
    return;
  }

  try {
    process.kill(-pid, signal);
  } catch {
    // Best effort: stopDevServer checks whether anything is left of it.
  }
}

/** Whether the server, or anything its command started, is still there (on Windows, the command alone). */
function isDevServerAlive(pid: number): boolean {
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Stops a dev server and waits for it to go. Resolves to false if it is still there after both signals. */
async function stopDevServer(pid: number): Promise<boolean> {
  for (const [signal, timeoutMs] of [['SIGTERM', 5_000], ['SIGKILL', 1_000]] as const) {
    killDetachedDevServer(pid, signal);
    const deadline = Date.now() + timeoutMs;
    while (isDevServerAlive(pid) && Date.now() < deadline) await delay(50);
    if (!isDevServerAlive(pid)) return true;
  }
  return false;
}

/** Stops the server of a folder, or joins the stop under way there. Undefined if there is none to stop. */
function stopDevServerIn(cwd: string): Promise<boolean> | undefined {
  const server = runningDevServers.get(cwd);
  if (!server) return undefined;
  server.replaced.abort();
  server.stopping ??= stopDevServer(server.pid).then((stopped) => {
    server.stopping = undefined;
    if (stopped) forgetDevServer(cwd, server);
    return stopped;
  });
  return server.stopping;
}

function forgetDevServer(cwd: string, server: DevServer): void {
  // A newer server may have taken this folder's place already.
  if (runningDevServers.get(cwd) === server) runningDevServers.delete(cwd);
}

/** Forgets a server whose command has exited, once nothing that the command started is left. */
function forgetDevServerWhenGone(cwd: string, server: DevServer): void {
  if (isDevServerAlive(server.pid)) setTimeout(() => forgetDevServerWhenGone(cwd, server), 1_000).unref();
  else forgetDevServer(cwd, server);
}

function waitForPort(port: number, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      if (signal?.aborted) { resolve(false); return; }
      if (Date.now() > deadline) { resolve(false); return; }
      const sock = createConnection({ host: LOCALHOST, port });
      sock.on('connect', () => { sock.destroy(); resolve(true); });
      sock.on('error', () => { setTimeout(check, 500); });
    };
    check();
  });
}

function extractUrlFromOutput(output: string): string | null {
  // Match common dev server URL patterns
  const m = output.match(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d+\/?/);
  return m ? m[0].replace('0.0.0.0', 'localhost') : null;
}

export function createStartDevServerTool(sendToRenderer?: SendToRenderer): ToolDefinition {
  return {
    name: 'start_dev_server',
    label: 'Start Dev Server',
    description:
      'Start a development server as a persistent background process. The server runs in ' +
      'a detached session so it survives tool timeouts. Use this instead of bash for any ' +
      'long-running dev server (npm run dev, pnpm run dev, vite, next dev, docusaurus start, etc.). ' +
      'The tool waits for the server to be ready, returns the URL, and opens it in the preview panel.',
    parameters: StartDevServerParams,
    async execute(_toolCallId, params, signal) {
      const { command, cwd, port: expectedPort } = params as Static<typeof StartDevServerParams>;

      if (!existsSync(cwd)) {
        return {
          content: [{ type: 'text', text: `Directory does not exist: ${cwd}` }],
          details: { cwd, error: 'directory not found' },
          isError: true,
        };
      }

      // Checked again after each wait: a second call for this folder may have
      // started its own server meanwhile, or the user stopped the chat.
      for (;;) {
        if (signal?.aborted) {
          return {
            content: [{ type: 'text', text: 'Cancelled before the dev server was started.' }],
            details: { cwd, command, error: 'cancelled' },
            isError: true,
          };
        }
        const stopping = stopDevServerIn(cwd);
        if (!stopping) break;
        if (!(await stopping)) {
          return {
            content: [{ type: 'text', text: `The dev server already running in ${cwd} did not stop, so no new one was started.` }],
            details: { cwd, command, error: 'previous dev server still running' },
            isError: true,
          };
        }
      }

      let output = '';

      const shellCommand = getDevServerShell(command);
      const child = spawn(shellCommand.file, shellCommand.args, {
        cwd,
        detached: true, // new process group — immune to parent signals
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, BROWSER: 'none', FORCE_COLOR: '0' },
        windowsHide: true,
      });

      if (!child.pid) {
        return {
          content: [{ type: 'text', text: `Failed to start dev server for command: ${command}` }],
          details: { cwd, command, error: 'missing child pid' },
          isError: true,
        };
      }

      // Unref so the Electron process can exit even if the dev server is still running
      child.unref();

      const server: DevServer = { pid: child.pid, replaced: new AbortController() };
      child.on('exit', () => forgetDevServerWhenGone(cwd, server));

      const collectOutput = (chunk: Buffer) => {
        output += chunk.toString();
        // Cap collected output to avoid unbounded memory
        if (output.length > 32_000) output = output.slice(-16_000);
      };

      let spawnError: string | null = null;
      let exitCode: number | null = null;

      child.stdout?.on('data', collectOutput);
      child.stderr?.on('data', collectOutput);
      child.on('error', (error) => {
        spawnError = error.message;
        output += `\n[spawn error] ${error.message}`;
      });
      child.on('exit', (code) => {
        exitCode = code;
      });

      runningDevServers.set(cwd, server);

      // Wait for the server to become ready
      const startTime = Date.now();
      const maxWaitMs = 30_000;
      const replaced = server.replaced.signal;
      const waitSignal = signal ? AbortSignal.any([signal, replaced]) : replaced;

      // If we know the port, poll for it
      if (expectedPort) {
        const ready = await waitForPort(expectedPort, maxWaitMs, waitSignal);
        // Once this server is replaced, the port may be the newer one's.
        if (ready && !replaced.aborted) {
          const url = `http://localhost:${expectedPort}`;
          sendBrowserPreviewOpen(sendToRenderer, url);
          return {
            content: [{ type: 'text', text: `Dev server running at ${url} (pid ${child.pid})` }],
            details: { url, pid: child.pid, cwd },
          };
        }
      }

      // Otherwise, watch the output for a URL
      const foundUrl = await new Promise<string | null>((resolve) => {
        const deadline = startTime + maxWaitMs;

        const poll = () => {
          if (waitSignal.aborted) { resolve(null); return; }
          const url = extractUrlFromOutput(output);
          if (url) { resolve(url); return; }
          if (Date.now() > deadline) { resolve(null); return; }
          setTimeout(poll, 500);
        };
        poll();
      });

      if (foundUrl) {
        // Give it a tiny bit more time after URL appears (compilation may still be running)
        const port = parseInt(new URL(foundUrl).port, 10);
        if (port) await waitForPort(port, 10_000, waitSignal);
      }

      if (replaced.aborted) {
        return {
          content: [{ type: 'text', text: `This dev server was replaced by a newer start in ${cwd}.` }],
          details: { cwd, command, error: 'replaced' },
          isError: true,
        };
      }

      if (foundUrl) {
        sendBrowserPreviewOpen(sendToRenderer, foundUrl);
        return {
          content: [{ type: 'text', text: `Dev server running at ${foundUrl} (pid ${child.pid})` }],
          details: { url: foundUrl, pid: child.pid, cwd },
        };
      }

      if (spawnError || exitCode !== null) {
        const tail = output.slice(-2000);
        return {
          content: [
            {
              type: 'text',
              text: `Dev server failed to stay running for command "${command}".\n\nOutput tail:\n${tail}`,
            },
          ],
          details: { pid: child.pid, cwd, command, spawnError, exitCode, outputTail: tail },
          isError: true,
        };
      }

      // Server didn't produce a URL — return what we have
      const tail = output.slice(-2000);
      return {
        content: [
          {
            type: 'text',
            text: `Dev server started (pid ${child.pid}) but no URL detected within ${maxWaitMs / 1000}s.\n\nOutput tail:\n${tail}`,
          },
        ],
        details: { pid: child.pid, cwd, outputTail: tail },
      };
    },
  };
}
