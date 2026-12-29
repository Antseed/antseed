type ShutdownCallback = () => Promise<void>;

let shutdownCallbacks: ShutdownCallback[] = [];
let isShuttingDown = false;
let exitCode = 0;
let runShutdown: (() => Promise<void>) | null = null;
let shutdownStartedAt = 0;
let onInterruptAgain: (() => void) | null = null;

/**
 * One Ctrl-C can arrive twice: the terminal signals the whole process group,
 * and npm, npx and pnpm pass the signal on to the command they run as well.
 */
const REPEATED_INTERRUPT_MS = 1_000;

/**
 * Register a callback to be called on shutdown (SIGINT/SIGTERM).
 * Multiple callbacks are called in LIFO order (last registered = first called).
 * The process exits after all callbacks complete.
 *
 * @param callback - Async function to run during shutdown
 * @param options.onInterruptAgain - For a shutdown that can take long: another
 *   Ctrl-C (SIGINT) while it runs calls this, to say so, and exits at once.
 *   Without it, and always on SIGTERM, a repeated signal is ignored.
 */
export function setupShutdownHandler(callback: ShutdownCallback, options: { onInterruptAgain?: () => void } = {}): void {
  shutdownCallbacks.push(callback);
  if (options.onInterruptAgain) onInterruptAgain = options.onInterruptAgain;

  // Only register signal handlers once
  if (shutdownCallbacks.length === 1) {
    const handler = async () => {
      if (isShuttingDown) return; // Prevent double-shutdown
      isShuttingDown = true;
      shutdownStartedAt = performance.now();

      // Execute callbacks in LIFO order
      const callbacks = [...shutdownCallbacks].reverse();
      for (const cb of callbacks) {
        try {
          await cb();
        } catch (err) {
          console.error('Shutdown error:', (err as Error).message);
        }
      }

      process.exit(exitCode);
    };
    runShutdown = handler;

    process.on('SIGINT', () => {
      if (isShuttingDown && onInterruptAgain && performance.now() - shutdownStartedAt >= REPEATED_INTERRUPT_MS) {
        try {
          onInterruptAgain();
        } catch (err) {
          console.error('Shutdown error:', err);
        }
        process.exit(130);
      }
      void handler();
    });
    process.on('SIGTERM', handler);
  }
}

/** Shuts down as SIGTERM would, for a stop asked for some other way. */
export function requestShutdown(): void {
  // Nothing registered yet (asked before anything started): nothing to clean up.
  if (runShutdown) void runShutdown();
  else process.exit(exitCode);
}

/** Exit code for a restart a supervisor should carry out (systemd `Restart=on-failure` restarts on it; Kubernetes on any exit). */
export const RESTART_EXIT_CODE = 75;

/** Whether the shutdown under way is a restart (state a restart reuses is kept). */
export function isRestarting(): boolean {
  return exitCode === RESTART_EXIT_CODE;
}

/** Shuts down like SIGTERM, then exits with `RESTART_EXIT_CODE` so the supervisor starts the process again. */
export function shutdownForRestart(): void {
  exitCode = RESTART_EXIT_CODE;
  void runShutdown?.();
}
