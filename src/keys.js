import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generatePair } from './wire/signing.js';

export function createKeyDirectory(path) {
  const pair = generatePair();
  mkdirSync(path, { mode: 0o700 });
  const publicPath = join(path, 'public.json');
  const privatePath = join(path, 'private.pkcs8');
  writeFileSync(privatePath, pair.privateKey, { mode: 0o600, flag: 'wx' });
  writeFileSync(publicPath, JSON.stringify({ publicKey: pair.publicKey }) + '\n', { mode: 0o600, flag: 'wx' });
  return { publicPath, privatePath };
}
