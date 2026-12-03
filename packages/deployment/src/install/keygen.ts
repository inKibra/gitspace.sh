import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { ed25519 } from '@noble/curves/ed25519.js';
import { accountIdOf } from './config.js';

/**
 * An install's account keys, made on the operator's computer. The root key is the account: its public half is the
 * config's `rootPublicKey`, its account id is derived from that, and its private half is the recovery key (`gsr_…`, as
 * the signup page writes it), which signs the bootstrap and recovers the account in a browser. The vault key is derived
 * from the root key (`vaultKeyOf`), so the recovery key is the one secret.
 */

const RECOVERY_KEY_PATTERN = /^gsr_[A-Za-z0-9_-]{43}$/u;

/** The recovery key for a root private key: `gsr_` and its 32 bytes in unpadded base64url. */
export function recoveryKeyOf(rootPrivateKey: Uint8Array): string {
  return `gsr_${Buffer.from(rootPrivateKey).toString('base64url')}`;
}

/** The root private key a recovery key holds. */
export function parseRecoveryKey(text: string): Uint8Array {
  const key = text.trim();
  if (!RECOVERY_KEY_PATTERN.test(key)) throw new Error('A recovery key is gsr_ and 43 base64url characters');
  const privateKey = Uint8Array.from(Buffer.from(key.slice(4), 'base64url'));
  if (recoveryKeyOf(privateKey) !== key) {
    privateKey.fill(0);
    throw new Error('The recovery key is not canonical');
  }
  return privateKey;
}

/** The root public key, base64, as `AUTH_PUBLIC_KEY` and the config's `rootPublicKey` hold it. */
export function rootPublicKeyOf(rootPrivateKey: Uint8Array): string {
  return Buffer.from(ed25519.getPublicKey(rootPrivateKey)).toString('base64');
}

/** The credential vault's key: sha256 over `gitspace-vault-v1\n` and the root private key (the signup page's rule). */
export function vaultKeyOf(rootPrivateKey: Uint8Array): Uint8Array {
  return Uint8Array.from(createHash('sha256').update('gitspace-vault-v1\n').update(rootPrivateKey).digest());
}

export type GeneratedKeys = { rootPublicKey: string; accountId: string; recoveryKeyFile: string };

/**
 * Makes a root key and writes its recovery key to `path`, a new file only its owner can read (0600). Returns only
 * public material: the root public key and the account id for the config, and where the recovery key is.
 */
export async function generateKeys(path: string): Promise<GeneratedKeys> {
  const rootPrivateKey = ed25519.utils.randomSecretKey();
  try {
    const rootPublicKey = rootPublicKeyOf(rootPrivateKey);
    await writeFile(path, `${recoveryKeyOf(rootPrivateKey)}\n`, { mode: 0o600, flag: 'wx' });
    return { rootPublicKey, accountId: accountIdOf(rootPublicKey), recoveryKeyFile: path };
  } finally {
    rootPrivateKey.fill(0);
  }
}
