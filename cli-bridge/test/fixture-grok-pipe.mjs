// Only loaded by Windows test children. Replace the Unix transport boundary
// while exercising the same HTTP/2 client, daemon protocol and turn wrappers.
import { registerHooks } from 'node:module';
import { createConnection } from 'node:net';
import { root } from '../adapters/grok/endpoint.mjs';

const daemon = new URL('../adapters/grok/daemon.mjs', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './endpoint.mjs' && context.parentURL === daemon)
      return { url: import.meta.url, shortCircuit: true };
    return next(specifier, context);
  },
});
export { root };
export const available = () => Boolean(process.env.GROK_FIXTURE_PIPE);
export const openSocket = () => createConnection(process.env.GROK_FIXTURE_PIPE);
