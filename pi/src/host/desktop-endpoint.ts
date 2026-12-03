import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function desktopState() {
  return process.env.SAGE_PI_DESKTOP_STATE || join(homedir(), '.sage-pi', 'desktop');
}

export function desktopBearer(secret: string, nonce: string) {
  if (secret.length < 24 || !/^[0-9a-f-]{36}$/.test(nonce)) throw Error('DESKTOP_OWNER_KEY_REQUIRED');
  return createHmac('sha256', secret).update('sage-pi/desktop/1/' + nonce).digest('hex');
}

export function publishDesktopEndpoint(dir: string, url: string, storeId: string, nonce: string) {
  const file = join(dir, 'endpoint.json');
  const temporary = file + '.' + randomUUID() + '.tmp';
  writeFileSync(temporary, JSON.stringify({ url, storeId, nonce, pid: process.pid }), { mode: 0o600 });
  renameSync(temporary, file);
}

export function readDesktopEndpoint(secret: string) {
  const card = JSON.parse(readFileSync(join(desktopState(), 'endpoint.json'), 'utf8'));
  return { url: card.url as string, token: desktopBearer(secret, card.nonce), storeId: String(card.storeId) };
}
