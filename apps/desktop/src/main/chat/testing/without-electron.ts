import module from 'node:module';

/**
 * Import this first in a test of a module that imports `electron`, then import
 * that module with `await import()`: under plain Node the package has no
 * exports to import. Nothing here may be called, and `safeStorage` is empty unless a test fills it. Also replaces the app's
 * gateway service with `gateway-service.ts`. Test support only.
 */
const STUB = `data:text/javascript,${encodeURIComponent('export const app = undefined, BrowserWindow = undefined, safeStorage = {};')}`;

type Resolve = (specifier: string, context: unknown) => { url: string; shortCircuit?: boolean };
// Node 24 has it; the installed Node types don't know it yet.
const { registerHooks } = module as unknown as {
  registerHooks: (hooks: { resolve: (specifier: string, context: unknown, next: Resolve) => ReturnType<Resolve> }) => void;
};

registerHooks({
  resolve: (specifier, context, nextResolve) => {
    if (specifier === 'electron') return { url: STUB, shortCircuit: true };
    if (specifier === '../gateway/service.js') return { url: new URL('./gateway-service.js', import.meta.url).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
