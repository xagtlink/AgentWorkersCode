// Windows protocol fixture only. Keep the product's Darwin/owner checks
// intact and replace just the private socket locations for these clients.
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';

export const home = resolve(process.env.CODEX_HOME);
const id = process.env.CODEX_FIXTURE_PIPE_ID;
if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('missing pipe id');
// ws+unix parses the path as a URL. A slash after "." would remove it.
export const endpoint = '//.\\pipe\\codex-worker-' + id;
export const native = '//.\\pipe\\codex-native-' + id;
export const sharedEnabled = () => process.env.AGENT_LINK_CODEX_SHARED !== '0';

const target = new URL('../adapters/codex-desktop/shared/endpoint.mjs', import.meta.url).href;
export const hooks = registerHooks({
  resolve(specifier, context, next) {
    const result = next(specifier, context);
    return result.url === target ? { url: import.meta.url, shortCircuit: true } : result;
  },
});
